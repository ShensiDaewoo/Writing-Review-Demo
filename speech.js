(function (root) {
  "use strict";

  const TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
  const TRANSCRIBE_MODEL = "gpt-transcribe";
  // The coach's voice. gpt-4o-mini-tts follows instructions for accent and tone; it is scheduled to
  // shut down on 2027-01-06 according to OpenAI's text-to-speech guide.
  const SPEECH_URL = "https://api.openai.com/v1/audio/speech";
  const SPEECH_MODEL = "gpt-4o-mini-tts";
  const SPEECH_VOICE = "cedar";
  const SPEECH_INSTRUCTIONS = "부산·경상도 사투리 억양과 말투로 읽는다. 친근한 고등학생 선배처럼 차분하고 다정하게 말한다. 적힌 글자는 바꾸거나 더하지 않고 그대로 읽는다.";
  const MAX_MS = 60000;
  const MIN_MS = 600;
  const REQUEST_TIMEOUT_MS = 120000;
  const MAX_KEYWORDS = 20;
  const MAX_LEARNED = 20;
  const HOLD = "[판독 보류]";
  // A spoken "끝" at the very end, with or without brackets or a period, is the end signal.
  const END_MARK = /(?:^|\s)\(?끝\)?[.!。]?\s*$/u;

  // Common Busan and Gyeongsang words with a standard reading. Used only as a reference
  // shown next to the student's own words and passed to the coach; never replaces them.
  const LEXICON = [
    ["억수로", "매우"], ["천지삐까리", "아주 많음"], ["단디", "단단히, 제대로"], ["퍼뜩", "빨리"],
    ["마이", "많이"], ["쪼매", "조금"], ["쪼매만", "조금만"], ["고마", "그만, 그냥"], ["마카", "모두"],
    ["낸중에", "나중에"], ["우째", "어떻게"], ["우짜노", "어떡하니"], ["뭐라카노", "뭐라고 하니"],
    ["머라카노", "뭐라고 하니"], ["와이라노", "왜 이러니"], ["와카노", "왜 그러니"],
    ["아이가", "아니냐(…잖아)"], ["아이다", "아니다"], ["아인데", "아닌데"],
    ["그라모", "그러면"], ["그라고", "그리고"], ["그래가", "그래서"], ["그래가꼬", "그래 가지고"],
    ["하모", "하면(또는 '그럼')"], ["되모", "되면"], ["있으모", "있으면"], ["없으모", "없으면"],
    ["몬", "못"], ["몬한다", "못한다"], ["몬하고", "못하고"], ["할끼다", "할 것이다"], ["될끼다", "될 것이다"],
    ["맞제", "맞지"], ["알겠제", "알겠지"], ["있제", "있지"],
    ["주이소", "주세요"], ["하이소", "하세요"], ["보이소", "보세요"]
  ];
  const LEXICON_MAP = new Map(LEXICON);
  const PROMPT_EXAMPLES = ["억수로", "단디", "퍼뜩", "마이", "아이가", "그라모", "하모"];

  function tokens(text) {
    return String(text || "").split(/\s+/u)
      .map(word => word.replace(/^[^0-9A-Za-z가-힣]+|[^0-9A-Za-z가-힣]+$/gu, ""))
      .filter(Boolean);
  }

  function gloss(text) {
    const seen = new Set();
    const found = [];
    tokens(text).forEach(word => {
      if (LEXICON_MAP.has(word) && !seen.has(word)) {
        seen.add(word);
        found.push({ dialect: word, standard: LEXICON_MAP.get(word) });
      }
    });
    return found;
  }

  function cleanKeyword(word) {
    const clean = String(word || "").replace(/[<>\r\n]/gu, " ").replace(/\s+/gu, " ").trim();
    return clean.length >= 2 && clean.length <= 30 ? clean : "";
  }

  function assignmentKeywords(assignment) {
    const rows = String((assignment && assignment.table) || "").split(/\n+/u)
      .map(row => row.split(/[,\t]/u).map(cell => cell.trim()))
      .filter(row => row.some(Boolean));
    const words = [];
    rows.slice(1).forEach(row => row[0] && words.push(row[0]));
    (rows[0] || []).slice(1).forEach(cell => cell && words.push(cell));
    return words;
  }

  function keywords(assignment, learned, dialect) {
    const list = assignmentKeywords(assignment).concat(dialect ? learned || [] : []);
    const out = [];
    list.map(cleanKeyword).forEach(word => { if (word && !out.includes(word)) out.push(word); });
    return out.slice(0, MAX_KEYWORDS);
  }

  function transcriptionPrompt(assignment, dialect) {
    const topic = String((assignment && assignment.topic) || "").replace(/[\r\n]+/gu, " ").trim().slice(0, 80);
    const parts = ["중학생이 국어 수업에서 " + (topic ? "'" + topic + "'에 대해 " : "") + "제안하는 말하기를 한다."];
    if (dialect) {
      parts.push("부산·경상도 방언과 억양이 섞일 수 있다. 방언은 표준어로 바꾸지 않고 들리는 대로 적는다(예: " + PROMPT_EXAMPLES.join(", ") + ").");
    }
    parts.push("알아듣기 어려운 부분은 추측하지 않고 " + HOLD + "라고 적는다.");
    return parts.join(" ");
  }

  // Words the student typed in while fixing a transcript. Kept in memory as hints for later requests.
  function learnWords(before, after) {
    const original = new Set(tokens(before));
    const out = [];
    tokens(after).forEach(word => {
      if (word.length < 2 || word.length > 15 || original.has(word) || out.includes(word)) return;
      if (!/[가-힣]/u.test(word) || word.includes("판독")) return;
      out.push(word);
    });
    return out;
  }

  function mergeLearned(list, words) {
    const out = (list || []).filter(word => !words.includes(word)).concat(words);
    return out.slice(-MAX_LEARNED);
  }

  function extension(type) {
    const value = String(type || "");
    if (value.includes("mp4") || value.includes("m4a")) return "m4a";
    if (value.includes("ogg")) return "ogg";
    if (value.includes("wav")) return "wav";
    if (value.includes("mpeg") || value.includes("mp3")) return "mp3";
    return "webm";
  }

  function pickMimeType(Recorder) {
    if (!Recorder || typeof Recorder.isTypeSupported !== "function") return "";
    return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]
      .find(type => { try { return Recorder.isTypeSupported(type); } catch (error) { return false; } }) || "";
  }

  // Records only between start() and stop(). The stream is closed the moment recording ends.
  function createRecorder(options) {
    const getDevices = options.getDevices;
    const getRecorderClass = options.getRecorderClass;
    const now = options.now || (() => Date.now());
    const setTimer = options.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = options.clearTimeout || (id => clearTimeout(id));
    const onAutoStop = options.onAutoStop || function () {};
    let stream = null;
    let recorder = null;
    let chunks = [];
    let startedAt = 0;
    let starting = null;
    let wantStop = false;
    let limitTimer = null;
    let finishing = null;

    function closeStream() {
      if (stream) stream.getTracks().forEach(track => { try { track.stop(); } catch (error) { /* already stopped */ } });
      stream = null;
    }

    async function start() {
      if (recorder || starting) return false;
      wantStop = false;
      starting = (async () => {
        const devices = getDevices();
        if (!devices || typeof devices.getUserMedia !== "function") throw new Error("이 기기에서는 마이크를 쓸 수 없어요.");
        const Recorder = getRecorderClass();
        if (typeof Recorder !== "function") throw new Error("이 기기에서는 녹음을 할 수 없어요.");
        stream = await devices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false
        });
        stream.getVideoTracks().forEach(track => { track.stop(); stream.removeTrack(track); });
        if (wantStop) { closeStream(); return false; }
        const mimeType = pickMimeType(Recorder);
        recorder = mimeType ? new Recorder(stream, { mimeType }) : new Recorder(stream);
        chunks = [];
        recorder.ondataavailable = event => { if (event.data && event.data.size) chunks.push(event.data); };
        recorder.start();
        startedAt = now();
        limitTimer = setTimer(() => { onAutoStop(); }, MAX_MS);
        return true;
      })();
      try { return await starting; }
      catch (error) { closeStream(); recorder = null; throw error; }
      finally { starting = null; }
    }

    // Resolves with { blob, ms } or null when nothing worth sending was recorded.
    function stop() {
      wantStop = true;
      if (finishing) return finishing;
      if (!recorder) return Promise.resolve(null);
      const active = recorder;
      clearTimer(limitTimer);
      finishing = new Promise(resolve => {
        const done = () => {
          const ms = now() - startedAt;
          const type = active.mimeType || (chunks[0] && chunks[0].type) || "audio/webm";
          const blob = chunks.length ? new Blob(chunks, { type }) : null;
          chunks = [];
          recorder = null;
          closeStream();
          finishing = null;
          resolve(blob && ms >= MIN_MS ? { blob, ms } : null);
        };
        active.onstop = done;
        try {
          if (active.state === "inactive") done(); else active.stop();
        } catch (error) { done(); }
      });
      return finishing;
    }

    function cancel() {
      wantStop = true;
      clearTimer(limitTimer);
      if (recorder) {
        const active = recorder;
        recorder = null;
        active.ondataavailable = null;
        active.onstop = null;
        try { if (active.state !== "inactive") active.stop(); } catch (error) { /* ignore */ }
      }
      chunks = [];
      closeStream();
    }

    return {
      start, stop, cancel,
      get recording() { return Boolean(recorder) || Boolean(starting); },
      get elapsed() { return recorder ? now() - startedAt : 0; }
    };
  }

  // Turns one coach line into speech. Only the app's own standard Korean line is sent, never the student's audio.
  async function synthesize(options) {
    const fetchImpl = options.fetch || root.fetch.bind(root);
    const text = String(options.text || "").trim().slice(0, 600);
    if (!text) throw new Error("읽을 말이 없어요.");
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      const response = await fetchImpl(SPEECH_URL, {
        method: "POST",
        headers: { "Authorization": "Bearer " + options.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model: SPEECH_MODEL, voice: SPEECH_VOICE, input: text, instructions: SPEECH_INSTRUCTIONS, response_format: "mp3" }),
        signal: controller ? controller.signal : undefined
      });
      if (!response.ok) {
        if (response.status === 401) throw new Error("API 키를 확인해 주세요.");
        if (response.status === 429) throw new Error("요청이 많아요. 잠시 후 다시 시도해 주세요.");
        throw new Error("목소리 요청이 실패했어요. (" + response.status + ")");
      }
      return await response.blob();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function transcribe(options) {
    const fetchImpl = options.fetch || root.fetch.bind(root);
    const form = new FormData();
    form.append("file", options.blob, "speech." + extension(options.blob.type));
    form.append("model", TRANSCRIBE_MODEL);
    form.append("languages[]", "ko");
    form.append("prompt", transcriptionPrompt(options.assignment, options.dialect));
    keywords(options.assignment, options.learned, options.dialect).forEach(word => form.append("keywords[]", word));
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      const response = await fetchImpl(TRANSCRIBE_URL, {
        method: "POST",
        headers: { "Authorization": "Bearer " + options.apiKey },
        body: form,
        signal: controller ? controller.signal : undefined
      });
      if (!response.ok) {
        if (response.status === 401) throw new Error("API 키를 확인해 주세요.");
        if (response.status === 429) throw new Error("요청이 많아요. 잠시 후 다시 시도해 주세요.");
        throw new Error("받아쓰기 요청이 실패했어요. (" + response.status + ")");
      }
      const data = await response.json();
      return { text: typeof data.text === "string" ? data.text.trim() : "" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  root.SpeechCoach = {
    TRANSCRIBE_URL, TRANSCRIBE_MODEL, SPEECH_URL, SPEECH_MODEL, SPEECH_VOICE, MAX_MS, MIN_MS, END_MARK, LEXICON,
    gloss, keywords, transcriptionPrompt, learnWords, mergeLearned, createRecorder, transcribe, synthesize
  };
})(window);
