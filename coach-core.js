(function (root) {
  "use strict";

  const MODEL = "gpt-6.3-astra";
  const API_URL = "https://api.openai.com/v1/responses";
  const ASPECTS = ["주장", "근거", "핵심 문구", "반론", "설득 표현"];
  const HOLD = "[판독 보류]";
  const SEGMENT_TTL_MS = 10 * 60 * 1000;
  const MAX_FRAMES_PER_READ = 64;
  const MAX_ROUNDS = 8;
  const REQUEST_TIMEOUT_MS = 120000;
  const BANNED = /점수|등급|채점|이해도|\d+\s*점(?![검선])|정확(하게|히|한)?\s*(읽|인식|판독)/u;
  const HOLD_VARIANTS = /\[\s*(?:\?+|판독\s*보류|불분명|읽을\s*수\s*없음|unclear|illegible)\s*\]/giu;

  function sentences(text) {
    return String(text).split(/(?<=[.!?。！？])\s+|\n+/u).map(part => part.trim()).filter(Boolean);
  }

  function completedSentences(text) {
    return sentences(text).filter(sentence => /[.!?。！？]$/u.test(sentence));
  }

  // Sentence-level history. While Hangul is being composed nothing is recorded;
  // only text whose syllables are complete reaches the history.
  function createHistory() {
    let composing = false;
    let previous = [];
    const changes = [];
    return {
      startComposition() { composing = true; },
      endComposition() { composing = false; },
      get composing() { return composing; },
      get changes() { return changes.slice(); },
      commit(text) {
        if (composing) return false;
        const next = sentences(text);
        const count = Math.max(previous.length, next.length);
        let changed = false;
        for (let i = 0; i < count; i++) {
          const before = previous[i] || "";
          const after = next[i] || "";
          if (before !== after) {
            changes.push({ before, after });
            changed = true;
          }
        }
        previous = next;
        return changed;
      }
    };
  }

  // Changed segments live only in memory and are deleted ten minutes after capture.
  function createSegmentStore(options) {
    const ttlMs = (options && options.ttlMs) || SEGMENT_TTL_MS;
    const now = (options && options.now) || Date.now;
    const segments = new Map();
    let sequence = 0;
    function purge() {
      const time = now();
      for (const [id, segment] of segments) {
        if (time - segment.createdAt >= ttlMs) segments.delete(id);
      }
    }
    return {
      add(input) {
        purge();
        const frames = (input.frames || []).slice().sort((a, b) => a.t - b.t);
        if (!frames.length) throw new Error("저장할 프레임이 없어요.");
        const fps = input.fps || 2;
        const segment = Object.freeze({
          id: (input.prefix || "segment") + "-" + (++sequence),
          frames: Object.freeze(frames),
          width: input.width,
          height: input.height,
          fps,
          duration: frames[frames.length - 1].t + 1 / fps,
          createdAt: now()
        });
        segments.set(segment.id, segment);
        return segment;
      },
      get(id) { purge(); return segments.get(id) || null; },
      purge,
      clear() { segments.clear(); },
      get size() { purge(); return segments.size; }
    };
  }

  function refuse(message) { return { kind: "refuse", output: message }; }

  // Decides what the app may hand to the model for one client video call.
  // Only the given segment, only inside its own time range, only frames.
  function planVideoCall(call, segment, expectedId) {
    if (!call || !call.call_id) return { kind: "abort", reason: "호출 정보가 없어요." };
    const clientCall = call.execution === "client" || (call.type === "video_read_call" && call.execution == null);
    if (!clientCall || call.file_id != null || call.video_id !== expectedId) {
      return { kind: "abort", reason: "허용되지 않은 영상 요청을 거절했어요." };
    }
    if (!segment) return call.type === "video_read_call"
      ? refuse("This segment was deleted from the device and can no longer be read.")
      : { kind: "abort", reason: "구간이 이미 삭제되었어요." };
    if (call.type === "video_metadata_call") {
      return {
        kind: "metadata",
        output: {
          duration_seconds: segment.duration,
          width: segment.width,
          height: segment.height,
          source_fps: segment.fps,
          has_audio: false
        }
      };
    }
    if (call.type !== "video_read_call") return { kind: "abort", reason: "알 수 없는 요청이에요." };
    if (call.status && call.status !== "completed") return { kind: "abort", reason: "요청이 완료되지 않았어요." };
    const start = Number(call.start_seconds);
    const end = Number(call.end_seconds);
    const range = "Only 0 to " + segment.duration.toFixed(2) + " seconds of this segment exist. Requests outside it are refused.";
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || start >= segment.duration || end > segment.duration + 1e-6) {
      return refuse(range);
    }
    const modalities = Array.isArray(call.modalities) ? call.modalities : [];
    if (!modalities.includes("frames") || !call.frames) return refuse("This segment has frames only and no audio.");
    const fps = Number(call.frames.fps);
    if (!Number.isFinite(fps) || fps <= 0) return refuse("Choose a positive frame rate.");
    const crop = call.frames.crop || null;
    if (crop && (crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0 ||
      crop.x + crop.width > segment.width || crop.y + crop.height > segment.height)) {
      return refuse("Choose a crop inside the frame dimensions.");
    }
    const size = call.frames.size || null;
    if (size && (!(size.width > 0) || !(size.height > 0) || size.width * size.height > 4096 * 4096)) {
      return refuse("Choose positive frame dimensions.");
    }
    const picked = [];
    let i = 0;
    let last = -Infinity;
    for (;;) {
      const target = start + i / fps;
      if (target >= end - 1e-9) break;
      const frame = segment.frames.find(item => item.t >= target - 1e-6 && item.t > last && item.t < end);
      if (!frame) break;
      picked.push(frame);
      if (picked.length > MAX_FRAMES_PER_READ) return refuse("Too many frames. Try a shorter interval or lower frame rate.");
      last = frame.t;
      i = Math.max(i + 1, Math.floor((frame.t - start) * fps + 1e-6) + 1);
    }
    if (!picked.length) return refuse("No frame falls inside this interval. Try a wider interval.");
    return { kind: "read", frames: picked, crop, size };
  }

  async function fulfillVideoCall(call, segment, expectedId, renderFrame) {
    const plan = planVideoCall(call, segment, expectedId);
    if (plan.kind === "abort") {
      const error = new Error(plan.reason);
      error.refused = true;
      throw error;
    }
    if (plan.kind === "metadata") {
      return { type: "video_metadata_call_output", execution: "client", call_id: call.call_id, output: plan.output };
    }
    let output;
    if (plan.kind === "refuse") {
      output = plan.output;
    } else {
      const frames = [];
      for (const frame of plan.frames) {
        frames.push({ timestamp_seconds: frame.t, image_url: await renderFrame(frame, plan.crop, plan.size, segment) });
      }
      output = { frames };
    }
    return { type: "video_read_call_output", execution: "client", call_id: call.call_id, status: "completed", output };
  }

  function normalizeReading(value) {
    if (typeof value !== "string") return "";
    return value.replace(HOLD_VARIANTS, HOLD).trim().slice(0, 4000);
  }

  function cleanKeywords(value) {
    if (!Array.isArray(value)) return [];
    return value.filter(item => typeof item === "string")
      .map(item => item.trim())
      .filter(item => item && item.length <= 15 && !BANNED.test(item))
      .slice(0, 3);
  }

  function cleanHint(hint) {
    if (!hint || typeof hint !== "object" || !ASPECTS.includes(hint.aspect)) return null;
    const message = typeof hint.message === "string" ? hint.message.trim().slice(0, 240) : "";
    const observation = typeof hint.observation === "string" ? hint.observation.trim().slice(0, 240) : "";
    if (!message || BANNED.test(message) || BANNED.test(observation)) return null;
    return { aspect: hint.aspect, observation, message, keywords: cleanKeywords(hint.keywords) };
  }

  function extractJson(text) {
    const source = String(text || "");
    const start = source.indexOf("{");
    const end = source.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("분석 결과를 읽지 못했어요.");
    try { return JSON.parse(source.slice(start, end + 1)); }
    catch (error) { throw new Error("분석 결과를 읽지 못했어요."); }
  }

  function parseCoach(text, kind) {
    const data = extractJson(text);
    const reading = normalizeReading(data.reading);
    if (kind === "hint") {
      const hint = cleanHint(data.hint);
      return { reading, hints: hint ? [hint] : [], finished: data.finished === true };
    }
    const seen = new Set();
    const feedback = (Array.isArray(data.feedback) ? data.feedback : []).map(cleanHint)
      .filter(item => item && !seen.has(item.aspect) && seen.add(item.aspect));
    feedback.sort((a, b) => ASPECTS.indexOf(a.aspect) - ASPECTS.indexOf(b.aspect));
    return {
      reading,
      underlined: normalizeReading(data.underlined),
      circledCell: normalizeReading(data.circled_cell),
      feedback
    };
  }

  function parseQuestion(text) {
    const data = extractJson(text);
    const question = typeof data.question === "string" ? data.question.trim() : "";
    if (!question || question.length > 120 || BANNED.test(question) || !/[?？]$/u.test(question)) {
      throw new Error("질문을 만들지 못했어요.");
    }
    return question;
  }

  // Only what the student confirmed reaches the teacher record and search.
  function createFeedbackStore(now) {
    const clock = now || Date.now;
    let pending = null;
    const records = [];
    return {
      setPending(result) { pending = JSON.parse(JSON.stringify(result)); },
      get pending() { return pending && JSON.parse(JSON.stringify(pending)); },
      discard() { pending = null; },
      confirm(editedText) {
        if (!pending) throw new Error("확인할 결과가 없어요.");
        const text = String(editedText || "").trim();
        if (!text) throw new Error("확인할 글이 비어 있어요.");
        const record = Object.freeze({ text, confirmedAt: clock() });
        records.push(record);
        pending = null;
        return record;
      },
      get records() { return records.slice(); },
      search(query) {
        const needle = String(query || "").trim();
        if (!needle) return [];
        return records.filter(record => record.text.includes(needle));
      }
    };
  }

  // Runs one analysis at a time without ever blocking the caller. Only the newest
  // waiting job is kept, and results from cancelled generations are dropped.
  function createLatestQueue(run, onResult, onError) {
    let running = false;
    let waiting = null;
    let generation = 0;
    async function pump() {
      if (running || !waiting) return;
      running = true;
      const job = waiting;
      waiting = null;
      const jobGeneration = generation;
      try {
        const result = await run(job);
        if (jobGeneration === generation) onResult(result, job);
      } catch (error) {
        if (jobGeneration === generation) onError(error, job);
      } finally {
        running = false;
        pump();
      }
    }
    return {
      push(job) { waiting = job; Promise.resolve().then(pump); },
      cancel() { waiting = null; generation++; },
      get busy() { return running || Boolean(waiting); }
    };
  }

  function tableText(assignment) {
    return (assignment && assignment.table ? assignment.table : "").trim() || "(없음)";
  }

  function basePrompt(assignment) {
    return [
      "너는 중학교 국어·정보 융합 수업의 '제안하는 글쓰기' 코치다.",
      "규칙:",
      "- 점수, 등급, 잘함과 못함 판정, 학생의 이해도 판단을 하지 않는다.",
      "- 학생 대신 문장을 써 주지 않는다. 무엇을 더 생각하면 좋을지 질문하거나 방향만 짚는다.",
      "- 핵심 키워드는 최대 3개, 각각 10자 이내의 낱말이나 짧은 구절로만 준다.",
      "- 모든 문장은 표준어 해요체로 쓴다. 결과가 정확하다고 말하지 않는다.",
      "- aspect는 반드시 다음 중 하나다: " + ASPECTS.join(", ") + ".",
      "  주장=무엇을 제안하는지, 근거=주장을 받치는 자료와 그 양, 핵심 문구=근거를 묶어 독자가 기억할 말,",
      "  반론=예상되는 반대 의견과 그에 대한 비판, 설득 표현=독자를 움직이는 표현.",
      "- 반드시 JSON 객체 하나만 출력한다.",
      "과제 주제: " + ((assignment && assignment.topic) || "(없음)"),
      "근거 자료 표(쉼표로 구분):",
      tableText(assignment)
    ].join("\n");
  }

  function videoRules(videoId) {
    return [
      "영상(video_id: " + videoId + ")은 학생이 종이에 쓰는 모습을 비춘 카메라 프레임이며 소리는 없다. 종이에 쓴 글과 표만 본다. 이 영상 안의 시간만 요청한다.",
      "- 읽기 어려운 낱말은 추측하지 말고 " + HOLD + " 라고 쓴다.",
      "- 줄을 그어 지운 말은 빼고 지금 남아 있는 글만 reading에 쓴다."
    ].join("\n");
  }

  function spokenRules(spoken) {
    const glossary = (spoken && Array.isArray(spoken.glossary) ? spoken.glossary : [])
      .filter(item => item && item.dialect && item.standard)
      .map(item => item.dialect + "=" + item.standard);
    return [
      "아래 내용은 학생이 말로 한 제안을 받아쓴 뒤 학생이 직접 확인한 글이다.",
      "- 부산·경상도 방언과 말투가 섞여 있을 수 있다. 방언, 억양, 말투는 고칠 점으로 말하지 않는다. 뜻만 보고 힌트를 준다.",
      "- 앞의 말과 뒤의 말이 어떻게 이어지는지도 살핀다.",
      glossary.length ? "- 방언 풀이(참고): " + glossary.join(", ") : ""
    ].filter(Boolean).join("\n");
  }

  function hintPrompt(assignment, text, videoId, spoken) {
    return [
      basePrompt(assignment),
      videoId ? videoRules(videoId) : spoken ? spokenRules(spoken) + "\n\n학생이 지금까지 말한 내용:\n" + text : "학생이 지금까지 쓴 글:\n" + text,
      "학생은 아직 " + (spoken ? "말하는" : "쓰는") + " 중이다. 가장 최근 부분을 중심으로 지금 도움이 될 힌트 하나만 준다. 필요 없으면 hint를 null로 둔다.",
      videoId ? "글의 맨 끝에 '(끝)'이 분명히 보일 때만 finished를 true로 둔다. 애매하면 false로 둔다." : "finished는 항상 false로 둔다.",
      "출력 형식: {\"reading\": \"" + (videoId ? "지금 보이는 글" : "") + "\", \"finished\": false, \"hint\": {\"aspect\": \"...\", \"message\": \"질문이나 방향 한두 문장\", \"keywords\": [\"...\"]}}"
    ].join("\n\n");
  }

  function finalPrompt(assignment, text, videoId, spoken) {
    return [
      basePrompt(assignment),
      videoId ? videoRules(videoId) + "\n- 밑줄 친 문장은 underlined에, 동그라미 친 표의 칸 내용은 circled_cell에 쓴다. 없거나 불분명하면 빈 문자열로 둔다."
        : spoken ? spokenRules(spoken) + "\n\n학생이 다 말한 내용:\n" + text : "학생이 다 쓴 글:\n" + text,
      "학생이 " + (spoken ? "말을" : "글을") + " 다 마쳤다. 다섯 측면마다 보이는 사실 한 문장(observation)과 힌트(message), 핵심 키워드를 준다.",
      "근거가 부족한지, 근거는 많지만 핵심 키워드와 핵심 문구가 약한지, 반론을 비판하는지, 상대를 설득할 표현이 있는지 살핀다.",
      "출력 형식: {\"reading\": \"" + (videoId ? "지금 보이는 글" : "") + "\", \"underlined\": \"\", \"circled_cell\": \"\", \"feedback\": [{\"aspect\": \"...\", \"observation\": \"...\", \"message\": \"...\", \"keywords\": [\"...\"]}]}"
    ].join("\n\n");
  }

  function questionPrompt(claim, cell) {
    return [
      "너는 중학교 국어·정보 융합 수업의 글쓰기 코치다.",
      "학생이 주장 문장과 근거로 쓴 표의 칸 하나를 골랐다.",
      "주장 문장: " + claim,
      "고른 칸: " + cell,
      "둘 사이의 관계를 스스로 따져 보게 하는 질문 하나만 쓴다. 답이나 힌트는 넣지 않는다. 표준어 한 문장, 물음표로 끝낸다.",
      "예: 주장 문장 '세 자리로 가장 많이 줄어든다', 고른 칸 '합계 · 현재 · 20건' → '이 칸으로 줄어드는 양도 알 수 있을까?'",
      "출력 형식: {\"question\": \"...\"}"
    ].join("\n");
  }

  function outputText(output) {
    let text = "";
    for (const item of output || []) {
      if (item.type !== "message" || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (part.type === "output_text" && typeof part.text === "string") text += part.text;
        if (part.type === "refusal") throw new Error("분석을 진행하지 못했어요.");
      }
    }
    if (!text) throw new Error("분석 결과가 비어 있어요.");
    return text;
  }

  function createOpenAIAnalyzer(config) {
    const apiKey = config.apiKey;
    const segments = config.segments;
    const renderFrame = config.renderFrame;
    const fetchImpl = config.fetch || root.fetch.bind(root);
    const log = config.log || null;

    async function post(body) {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
      try {
        if (log) log.push(JSON.parse(JSON.stringify(body)));
        const response = await fetchImpl(API_URL, {
          method: "POST",
          headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller ? controller.signal : undefined
        });
        if (!response.ok) {
          if (response.status === 401) throw new Error("API 키를 확인해 주세요.");
          if (response.status === 429) throw new Error("요청이 많아요. 잠시 후 다시 시도해 주세요.");
          throw new Error("분석 요청이 실패했어요. (" + response.status + ")");
        }
        return await response.json();
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function run(prompt, segmentId) {
      const content = [{ type: "input_text", text: prompt }];
      if (segmentId) content.push({ type: "input_video_reference", execution: "client", video_id: segmentId });
      const history = [{ role: "user", content }];
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const body = { model: MODEL, input: history, store: false, include: ["reasoning.encrypted_content"] };
        if (segmentId) {
          body.tools = [{ type: "video_read", execution: "client" }];
          body.parallel_tool_calls = false;
        }
        const response = await post(body);
        if (response.status && response.status !== "completed") throw new Error("분석이 끝나지 않았어요.");
        const output = Array.isArray(response.output) ? response.output : [];
        const calls = output.filter(item => item.type === "video_metadata_call" || item.type === "video_read_call");
        if (!calls.length) return outputText(output);
        if (!segmentId) throw new Error("허용되지 않은 영상 요청을 거절했어요.");
        for (const item of output) {
          const replay = JSON.parse(JSON.stringify(item));
          if (item.type === "video_read_call" && replay.execution == null) replay.execution = "client";
          history.push(replay);
        }
        for (const call of calls) {
          history.push(await fulfillVideoCall(call, segments.get(segmentId), segmentId, renderFrame));
        }
      }
      throw new Error("분석 요청이 너무 길어졌어요.");
    }

    return {
      kind: "openai",
      async hint(job) {
        const prompt = hintPrompt(job.assignment, job.text, job.segmentId, job.spoken);
        return parseCoach(await run(prompt, job.segmentId), "hint");
      },
      async final(job) {
        const prompt = finalPrompt(job.assignment, job.text, job.segmentId, job.spoken);
        return parseCoach(await run(prompt, job.segmentId), "final");
      },
      async question(claim, cell) {
        return parseQuestion(await run(questionPrompt(claim, cell), null));
      }
    };
  }

  // Rule-based sample hints used when no API key is entered. Text only, nothing leaves the device.
  const CLAIM = /(해야\s*한다|해야\s*합니다|필요하다|필요합니다|제안한다|제안합니다|바란다|바랍니다|하자|합시다|좋겠다|좋겠습니다)/u;
  const EVIDENCE = /(\d|왜냐하면|때문|따르면|조사|결과|자료|표에서|통계|실제로|예를\s*들어)/gu;
  const COUNTER = /(물론|반면|반대로|하지만\s*일부|라는\s*의견|라고\s*말하는|걱정|우려)/u;
  const PERSUADE = /(우리|함께|여러분|할\s*수\s*있|지킬\s*수|만들\s*수|상상해|생각해\s*보)/u;

  function tableKeywords(assignment) {
    const rows = tableText(assignment).split(/\n+/u).map(row => row.split(/[,\t]/u).map(cell => cell.trim()));
    const words = [];
    rows.slice(1).forEach(row => row[0] && words.push(row[0]));
    (rows[0] || []).slice(1).forEach(cell => cell && words.push(cell));
    return words.filter(word => word.length <= 10 && word !== "(없음)").slice(0, 3);
  }

  function repeatedWords(text) {
    const counts = new Map();
    (String(text).match(/[가-힣A-Za-z]{2,}/gu) || []).forEach(word => {
      const stem = word.replace(/(은|는|이|가|을|를|에|의|도|로|으로|에서|와|과|하고|이다|입니다|한다|합니다)$/u, "");
      if (stem.length >= 2) counts.set(stem, (counts.get(stem) || 0) + 1);
    });
    return [...counts].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1]).map(([word]) => word);
  }

  function localAspects(text, assignment) {
    const evidence = (String(text).match(EVIDENCE) || []).length;
    const repeated = repeatedWords(text);
    const items = [];
    items.push(CLAIM.test(text)
      ? { aspect: "주장", observation: "제안하는 문장이 있어요.", message: "읽는 사람이 무엇을 해야 하는지 한 문장으로 바로 알 수 있나요?", keywords: [] }
      : { aspect: "주장", observation: "무엇을 제안하는지 드러난 문장을 아직 찾지 못했어요.", message: "이 글로 누구에게 무엇을 바꾸자고 말하고 싶은가요?", keywords: ["제안", "해야 한다"] });
    items.push(evidence === 0
      ? { aspect: "근거", observation: "주장을 받치는 자료나 수치가 아직 보이지 않아요.", message: "표에서 주장을 받쳐 줄 칸을 찾아볼까요?", keywords: tableKeywords(assignment) }
      : { aspect: "근거", observation: "근거로 보이는 표현이 " + evidence + "곳 있어요.", message: "각 근거가 주장의 어느 부분을 받치는지 이어서 생각해 볼까요?", keywords: [] });
    items.push(evidence >= 2 && !repeated.length
      ? { aspect: "핵심 문구", observation: "근거는 여러 개인데 되풀이되는 핵심 낱말이 보이지 않아요.", message: "이 근거들을 한마디로 묶는다면 어떤 말이 될까요?", keywords: tableKeywords(assignment) }
      : { aspect: "핵심 문구", observation: repeated.length ? "되풀이한 낱말이 있어요." : "아직 핵심 낱말이 드러나지 않았어요.", message: "읽는 사람이 글을 덮은 뒤에도 기억할 말은 무엇인가요?", keywords: repeated.slice(0, 3) });
    items.push(COUNTER.test(text)
      ? { aspect: "반론", observation: "반대 의견을 다룬 부분이 있어요.", message: "그 반대 의견이 왜 받아들이기 어려운지 근거로 말할 수 있나요?", keywords: [] }
      : { aspect: "반론", observation: "반대 의견을 다룬 부분이 아직 없어요.", message: "이 제안에 반대하는 사람은 무엇을 걱정할까요?", keywords: ["물론", "하지만"] });
    items.push(PERSUADE.test(text)
      ? { aspect: "설득 표현", observation: "읽는 사람을 부르거나 함께하자는 표현이 있어요.", message: "제안을 따르면 읽는 사람에게 무엇이 좋아지는지 드러나 있나요?", keywords: [] }
      : { aspect: "설득 표현", observation: "읽는 사람에게 말을 거는 표현이 아직 없어요.", message: "읽는 사람이 '나와 관련 있다'고 느끼게 하려면 누구를 부르면 좋을까요?", keywords: ["우리", "함께"] });
    return items;
  }

  function createLocalAnalyzer() {
    return {
      kind: "local",
      async hint(job) {
        const items = localAspects(job.text || "", job.assignment);
        const needed = items.find(item => /아직|찾지 못|보이지 않/u.test(item.observation));
        return { reading: "", hints: needed ? [needed] : [] };
      },
      async final(job) {
        return { reading: "", underlined: "", circledCell: "", feedback: localAspects(job.text || "", job.assignment) };
      },
      async question(claim, cell) { return localQuestion(claim, cell); }
    };
  }

  function localQuestion(claim, cell) {
    const text = String(claim);
    if (/줄/u.test(text)) return "이 칸으로 줄어드는 양도 알 수 있을까?";
    if (/늘|증가/u.test(text)) return "이 칸으로 늘어나는 양도 알 수 있을까?";
    if (/많|적|크|작|차이/u.test(text)) return "이 칸 하나로 무엇과 무엇의 차이를 알 수 있을까?";
    return "이 칸은 문장의 주장과 어떤 관련이 있을까?";
  }

  function parseTable(text) {
    return String(text || "").split(/\n+/u).map(row => row.trim()).filter(Boolean)
      .map(row => row.split(/[,\t]/u).map(cell => cell.trim()));
  }

  root.CoachCore = {
    MODEL, ASPECTS, HOLD, SEGMENT_TTL_MS,
    sentences, completedSentences, createHistory, createSegmentStore,
    planVideoCall, fulfillVideoCall, parseCoach, parseQuestion, normalizeReading,
    createFeedbackStore, createLatestQueue, createOpenAIAnalyzer, createLocalAnalyzer,
    localQuestion, parseTable
  };
})(window);
