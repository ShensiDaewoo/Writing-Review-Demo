(async function () {
  "use strict";

  const Core = window.CoachCore;
  const Paper = window.PaperCapture;
  const results = [];
  const report = document.getElementById("report");
  const frame = document.getElementById("app");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const JAMO = /[\u3131-\u318E]/u;

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  async function test(name, body) {
    try {
      await body();
      results.push("PASS " + name);
    } catch (error) {
      results.push("FAIL " + name + " :: " + (error && error.message));
    }
    report.textContent = results.join("\n");
  }

  async function waitFor(check, ms, label) {
    const until = Date.now() + (ms || 10000);
    while (Date.now() < until) {
      try { if (check()) return; } catch (error) { /* keep waiting */ }
      await sleep(50);
    }
    throw new Error("시간 초과: " + label);
  }

  let loads = 0;
  async function loadApp() {
    frame.src = "index.html?run=" + (++loads);
    await waitFor(() => frame.contentWindow.CoachApp && frame.contentWindow.location.search === "?run=" + loads, 15000, "앱 불러오기");
    const w = frame.contentWindow;
    return { w, d: w.document };
  }

  function typeInto(w, element, value, composing) {
    element.value = value;
    element.dispatchEvent(new w.InputEvent("input", { bubbles: true, isComposing: Boolean(composing), inputType: "insertText" }));
  }

  function stubLocal(w, overrides) {
    const base = { kind: "local", hint: async () => ({ hints: [] }), final: async () => ({ reading: "", feedback: [] }), question: async () => "이 칸은 문장의 주장과 어떤 관련이 있을까?" };
    w.CoachCore.createLocalAnalyzer = () => Object.assign({}, base, overrides);
  }

  function fakeResponse(output) {
    return { ok: true, status: 200, json: async () => ({ status: "completed", output }) };
  }

  function message(json) {
    return { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(json) }] };
  }

  // Replaces the device camera with a canvas. facing sets what the track reports.
  function fakeCamera(w, d, width, height, facing) {
    const constraints = [];
    const canvas = d.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height);
    const stream = canvas.captureStream(4);
    if (facing) stream.getVideoTracks().forEach(track => { track.getSettings = () => ({ facingMode: facing }); });
    const devices = { getUserMedia: async c => { constraints.push(JSON.parse(JSON.stringify(c))); return stream; } };
    Object.defineProperty(w.navigator, "mediaDevices", { configurable: true, value: devices });
    const video = d.getElementById("preview");
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => width });
    Object.defineProperty(video, "videoHeight", { configurable: true, get: () => height });
    video.play = () => Promise.resolve();
    if (!w.realCreateCapture) w.realCreateCapture = w.PaperCapture.createCapture;
    w.PaperCapture.createCapture = options => w.realCreateCapture(Object.assign({}, options, { source: canvas }));
    return { canvas, ctx, constraints, stream };
  }

  async function brightness(url, x, y) {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const data = context.getImageData(x, y, 1, 1).data;
    return (data[0] + data[1] + data[2]) / 3;
  }

  // A desk with a sheet of paper, small 12 px handwriting and an optional hand.
  function paperScene(ctx, words, handX) {
    ctx.fillStyle = "#8c7f70"; ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = "#eeebe4"; ctx.fillRect(200, 120, 880, 520);
    ctx.fillStyle = "#222"; ctx.font = "12px 'Malgun Gothic', sans-serif";
    words.forEach(word => ctx.fillText(word.text, word.x, 300));
    if (handX != null) { ctx.fillStyle = "#c89f84"; ctx.fillRect(handX, 260, 300, 200); }
  }

  // The hand comes in, the words appear, the hand leaves, then a quiet wait.
  async function writeBout(ctx, before, after) {
    for (const x of [420, 390, 360]) { paperScene(ctx, before, x); await sleep(250); }
    for (const x of [330, 360, 390]) { paperScene(ctx, after, x); await sleep(250); }
    paperScene(ctx, after, null);
    await sleep(3000);
  }

  function outputsOf(body, type) {
    return body.input.filter(item => item.type === type);
  }

  function makeSegments() {
    const store = Core.createSegmentStore();
    const a = store.add({ prefix: "segment", frames: [{ t: 0, url: "data:image/jpeg;base64,A0" }, { t: 0.5, url: "data:image/jpeg;base64,A1" }, { t: 1, url: "data:image/jpeg;base64,A2" }], width: 640, height: 480, fps: 2 });
    const b = store.add({ prefix: "segment", frames: [{ t: 0, url: "data:image/jpeg;base64,B0" }, { t: 0.5, url: "data:image/jpeg;base64,B1" }], width: 640, height: 480, fps: 2 });
    return { store, a, b };
  }

  const read = (id, start, end, extra) => Object.assign({ type: "video_read_call", call_id: "r" + start + "-" + end, execution: "client", status: "completed", video_id: id, start_seconds: start, end_seconds: end, modalities: ["frames"], frames: { fps: 2 } }, extra || {});

  /* 1 */
  await test("1. 한글 조합 중간 입력은 이력과 힌트 요청에 남지 않는다", async () => {
    const { w, d } = await loadApp();
    const jobs = [];
    stubLocal(w, { hint: async job => { jobs.push(job.text); return { hints: [] }; } });
    const essay = d.getElementById("essay");
    const history = w.CoachApp.history;
    const sentence = "학교 앞에 신호등을 설치해야 한다";
    essay.dispatchEvent(new w.CompositionEvent("compositionstart", { bubbles: true }));
    for (const partial of ["ㅎ", "하", "핛", "학교 앞에 신호등을 설ㅊ", "학교 앞에 신호등을 설치해야 한ㄷ", sentence]) {
      typeInto(w, essay, partial, true);
    }
    typeInto(w, essay, "학교 앞에 신호등을 설치해야 한ㄷ.", false);
    assert(history.changes.length === 0, "조합 중 입력이 이력에 남았어요: " + JSON.stringify(history.changes));
    await sleep(2000);
    assert(jobs.length === 0, "조합 중에 힌트 요청이 나갔어요.");
    essay.value = sentence;
    essay.dispatchEvent(new w.CompositionEvent("compositionend", { bubbles: true, data: "다" }));
    typeInto(w, essay, sentence + ".", false);
    const changes = history.changes;
    assert(changes.length === 2, "완성 후 이력 개수가 2가 아니에요: " + JSON.stringify(changes));
    assert(changes.every(change => !JAMO.test(change.after) && !JAMO.test(change.before)), "낱자모가 이력에 남았어요.");
    await sleep(2000);
    assert(jobs.length === 1 && jobs[0] === sentence + ".", "힌트 요청 내용이 달라요: " + JSON.stringify(jobs));
    const unit = Core.createHistory();
    unit.startComposition();
    assert(unit.commit("ㄱ") === false && unit.changes.length === 0, "조합 중 commit이 기록됐어요.");
  });

  /* 2 */
  await test("2. 고른 구간 밖 요청은 거절하고 프레임을 보내지 않는다", async () => {
    const { a, b } = makeSegments();
    const plan = call => Core.planVideoCall(call, a, a.id);
    assert(plan(read(a.id, 0, 600)).kind === "refuse", "0~600초 요청이 거절되지 않았어요.");
    assert(plan(read(a.id, 5, 6)).kind === "refuse", "구간 뒤쪽 요청이 거절되지 않았어요.");
    assert(plan(read(a.id, -1, 1)).kind === "refuse", "음수 시작이 거절되지 않았어요.");
    assert(plan(read(a.id, 0, 1, { modalities: ["audio"] })).kind === "refuse", "오디오만 요청이 거절되지 않았어요.");
    assert(plan(read(b.id, 0, 1)).kind === "abort", "다른 구간 요청이 막히지 않았어요.");
    assert(plan(read(a.id, 0, 1, { file_id: "file-1" })).kind === "abort", "파일 요청이 막히지 않았어요.");
    assert(plan(read(a.id, 0, 1, { execution: "server" })).kind === "abort", "서버 실행 요청이 막히지 않았어요.");
    const ok = plan(read(a.id, 0.5, 1.5));
    assert(ok.kind === "read" && ok.frames.map(f => f.t).join() === "0.5,1", "구간 안 프레임 선택이 달라요.");

    const bodies = [];
    const script = [
      [{ type: "reasoning", id: "rs1", encrypted_content: "enc", summary: [] }, { type: "video_metadata_call", call_id: "m1", execution: "client", video_id: a.id }],
      [read(a.id, 0, 600, { modalities: ["frames", "audio"] })],
      [read(a.id, 0.5, 1.5, { modalities: ["frames", "audio"] })],
      [message({ reading: "", finished: false, hint: { aspect: "근거", message: "표의 어느 칸이 이 문장을 받쳐 주나요?", keywords: ["합계"] } })]
    ];
    const store = Core.createSegmentStore();
    const seg = store.add({ prefix: "segment", frames: a.frames, width: 640, height: 480, fps: 2 });
    store.add({ prefix: "segment", frames: b.frames, width: 640, height: 480, fps: 2 });
    script[0][1].video_id = seg.id; script[1][0].video_id = seg.id; script[2][0].video_id = seg.id;
    const live = Core.createOpenAIAnalyzer({
      apiKey: "test", segments: store, renderFrame: f => Promise.resolve(f.url),
      fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return fakeResponse(script[bodies.length - 1]); }
    });
    const result = await live.hint({ assignment: { topic: "t", table: "" }, text: "", segmentId: seg.id });
    assert(bodies.length === 4, "요청 횟수가 4가 아니에요: " + bodies.length);
    assert(bodies[0].tools[0].type === "video_read" && bodies[0].tools[0].execution === "client", "클라이언트 실행 도구가 아니에요.");
    const meta = outputsOf(bodies[1], "video_metadata_call_output")[0];
    assert(meta && meta.output.has_audio === false, "메타데이터가 소리 없음으로 나가지 않았어요.");
    const refused = outputsOf(bodies[2], "video_read_call_output")[0];
    assert(refused && typeof refused.output === "string", "구간 밖 요청에 거절 문자열이 가지 않았어요.");
    const served = outputsOf(bodies[3], "video_read_call_output").find(o => o.call_id === "r0.5-1.5");
    assert(served && served.output.frames.map(f => f.timestamp_seconds).join() === "0.5,1", "보낸 프레임이 구간과 달라요.");
    assert(!("audio" in served.output), "오디오가 출력에 들어갔어요.");
    assert(bodies.every(body => !JSON.stringify(body).includes("base64,B")), "고르지 않은 구간의 프레임이 나갔어요.");
    assert(outputsOf(bodies[1], "reasoning").length === 1, "이전 출력 전체를 다시 보내지 않았어요.");
    assert(result.hints.length === 1, "힌트를 받지 못했어요.");

    const other = [];
    const sneaky = Core.createOpenAIAnalyzer({
      apiKey: "test", segments: store, renderFrame: f => Promise.resolve(f.url),
      fetch: async (url, init) => { other.push(init.body); return fakeResponse([read("segment-2", 0, 1)]); }
    });
    let refusedError = null;
    try { await sneaky.hint({ assignment: {}, text: "", segmentId: seg.id }); } catch (error) { refusedError = error; }
    assert(refusedError && /거절/u.test(refusedError.message), "다른 구간 요청에서 멈추지 않았어요.");
    assert(other.length === 1 && !other[0].includes("base64,B"), "다른 구간 프레임이 나갔어요.");
  });

  /* 3 */
  await test("3. 확인하지 않은 문구는 저장도 검색도 되지 않는다", async () => {
    const store = Core.createFeedbackStore();
    store.setPending({ reading: "후문 삼거리 [판독 보류] 추정문구" });
    assert(store.records.length === 0 && store.search("추정문구").length === 0, "확인 전 문구가 검색됐어요.");
    store.discard();
    assert(store.records.length === 0 && store.pending === null, "버린 결과가 남았어요.");

    const { w, d } = await loadApp();
    stubLocal(w, { final: async () => ({ reading: "", feedback: [{ aspect: "근거", observation: "", message: "표의 어느 칸을 썼나요?", keywords: [] }] }) });
    const essay = d.getElementById("essay");
    typeInto(w, essay, "학교 앞 신호등을 늘려야 한다. 사고가 많이 줄었다.", false);
    d.getElementById("finishKeyboard").click();
    await waitFor(() => !d.getElementById("readingBlock").hidden, 5000, "전체 피드백");
    const record = w.CoachApp.feedback;
    assert(record.records.length === 0 && record.search("신호등").length === 0, "확인 전에 기록됐어요.");
    d.getElementById("search").value = "신호등";
    d.getElementById("search").dispatchEvent(new w.Event("input"));
    assert(/찾는 문장이 없어요/u.test(d.getElementById("records").textContent), "교사 기록에 확인 전 글이 보였어요.");
    d.getElementById("discard").click();
    assert(record.records.length === 0, "버린 뒤에 기록됐어요.");
    assert(d.getElementById("pair").hidden, "확인 전에 질문 영역이 열렸어요.");
    d.getElementById("finishKeyboard").click();
    await waitFor(() => !d.getElementById("readingBlock").hidden, 5000, "두 번째 전체 피드백");
    d.getElementById("reading").value = "학교 앞 신호등을 꼭 늘려야 한다.";
    d.getElementById("confirm").click();
    assert(record.records.length === 1 && record.search("꼭 늘려야").length === 1, "확인한 글이 기록되지 않았어요.");
    assert(record.search("사고가 많이").length === 0, "학생이 지운 문구가 검색됐어요.");
  });

  /* 4 */
  await test("4. 분석이 31초 늦어도 키보드 입력과 종이 촬영이 끊기지 않는다", async () => {
    const { w, d } = await loadApp();
    let started = 0;
    let finished = 0;
    stubLocal(w, {
      hint: async () => {
        started++;
        await new Promise(resolve => w.setTimeout(resolve, 31000));
        finished++;
        return { hints: [{ aspect: "근거", observation: "", message: "늦게 도착한 힌트예요.", keywords: [] }] };
      }
    });
    const essay = d.getElementById("essay");
    let text = "횡단보도를 넓혀야 한다.";
    typeInto(w, essay, text, false);
    await waitFor(() => started === 1, 5000, "분석 시작");
    let lagMax = 0;
    for (let second = 0; second < 32; second++) {
      const before = Date.now();
      text += "가";
      essay.focus();
      typeInto(w, essay, text, false);
      lagMax = Math.max(lagMax, Date.now() - before);
      assert(essay.value === text, second + "초에 입력이 반영되지 않았어요.");
      assert(!essay.disabled && !essay.readOnly, second + "초에 입력 칸이 잠겼어요.");
      await sleep(1000);
    }
    assert(lagMax < 200, "입력 처리에 " + lagMax + "ms가 걸렸어요.");
    await waitFor(() => finished >= 1 && /늦게 도착한 힌트/u.test(d.getElementById("hints").textContent), 40000, "늦은 힌트 표시");

    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 240;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 320, 240);
    const store = Core.createSegmentStore();
    const segments = [];
    let analyses = 0;
    const queue = Core.createLatestQueue(async () => { await sleep(31000); analyses++; }, () => {}, () => {});
    const capture = Paper.createCapture({ source: canvas, getCrop: () => ({ x: 0, y: 0, width: 320, height: 240 }), store, onSegment: seg => { segments.push(seg); queue.push(seg.id); } });
    capture.start();
    await sleep(1000);
    const write = async row => {
      for (let i = 0; i < 8; i++) {
        ctx.fillStyle = "#000"; ctx.fillRect(20 + i * 30, 30 + row * 40, 22, 22);
        await sleep(250);
      }
      await sleep(2500);
    };
    await write(0);
    assert(segments.length === 1, "첫 글 변화 구간이 생기지 않았어요: " + segments.length);
    const ticksAtStart = capture.ticks;
    await write(1);
    await write(2);
    assert(analyses === 0 && segments.length === 3, "첫 분석이 끝나기 전에 구간 2, 3이 생기지 않았어요.");
    await sleep(25000);
    const ticks = capture.ticks - ticksAtStart;
    assert(segments.length === 3, "분석을 기다리는 동안 구간이 " + segments.length + "개만 생겼어요.");
    assert(ticks >= Math.floor(31000 / Paper.TICK_MS * 0.9), "분석을 기다리는 동안 촬영 확인이 " + ticks + "번만 돌았어요.");
    capture.stop();
    const seg = segments[0];
    assert(seg.frames.every((f, i) => i === 0 || f.t > seg.frames[i - 1].t), "프레임 시간이 증가하지 않아요.");
    assert(seg.frames.every(f => f.url.startsWith("data:image/jpeg")), "프레임 형식이 달라요.");
  });

  /* extras */
  await test("추가: 손이 지나가기만 하고 글이 그대로면 구간을 남기지 않는다", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 240;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 320, 240);
    const store = Core.createSegmentStore();
    const segments = [];
    const capture = Paper.createCapture({ source: canvas, getCrop: () => ({ x: 0, y: 0, width: 320, height: 240 }), store, onSegment: seg => segments.push(seg) });
    capture.start();
    await sleep(1000);
    ctx.fillStyle = "#888"; ctx.fillRect(100, 60, 120, 120);
    await sleep(750);
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 320, 240);
    await sleep(3000);
    await sleep(5000);
    capture.stop();
    assert(segments.length === 0, "변화 없는 구간이 " + segments.length + "개 남았어요.");
    assert(store.size === 0, "보관소에 구간이 남았어요.");
  });

  await test("추가: 구간은 10분이 지나면 지워지고 지운 구간은 읽을 수 없다", async () => {
    let now = 0;
    const store = Core.createSegmentStore({ now: () => now });
    const seg = store.add({ frames: [{ t: 0, url: "data:x" }], width: 10, height: 10, fps: 2 });
    now = 9 * 60 * 1000;
    assert(store.get(seg.id), "10분 전에 지워졌어요.");
    now = 10 * 60 * 1000;
    assert(store.get(seg.id) === null && store.size === 0, "10분 뒤에도 남아 있어요.");
    assert(Core.planVideoCall(read(seg.id, 0, 0.5), null, seg.id).kind === "refuse", "지운 구간 읽기가 거절되지 않았어요.");
  });

  await test("추가: 판독 보류 표기와 점수·등급·정확성 표현 걸러 내기", async () => {
    const parsed = Core.parseCoach(JSON.stringify({ reading: "사고가 [?] 줄었다 [illegible]", underlined: "[불분명]", circled_cell: "", feedback: [
      { aspect: "근거", observation: "", message: "이 글은 80점이에요.", keywords: [] },
      { aspect: "반론", observation: "", message: "반대하는 사람은 무엇을 걱정할까요?", keywords: ["등급", "걱정", "안전"] },
      { aspect: "설득 표현", observation: "", message: "정확하게 읽었어요.", keywords: [] },
      { aspect: "평가", observation: "", message: "다른 측면", keywords: [] }
    ] }), "final");
    assert(parsed.reading === "사고가 [판독 보류] 줄었다 [판독 보류]", "판독 보류 표기가 달라요: " + parsed.reading);
    assert(parsed.underlined === "[판독 보류]", "밑줄 판독 보류가 달라요.");
    assert(parsed.feedback.length === 1 && parsed.feedback[0].aspect === "반론", "금지 표현이 걸러지지 않았어요.");
    assert(parsed.feedback[0].keywords.join() === "걱정,안전", "키워드 필터가 달라요.");
  });

  await test("추가: 종이 쓰기는 마이크 없이 카메라만 쓰고, 멈추면 검토 배너, 확인 후 질문은 한 번에 하나", async () => {
    const { w, d } = await loadApp();
    const { ctx, constraints, stream: fakeStream } = fakeCamera(w, d, 640, 480);

    const bodies = [];
    w.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const text = JSON.stringify(body);
      if (/주장 문장:/u.test(text)) return fakeResponse([message({ question: "이 칸으로 줄어드는 양도 알 수 있을까?" })]);
      const ref = body.input[0].content.find(part => part.type === "input_video_reference");
      const answered = body.input.some(item => item.type === "video_read_call_output");
      if (!answered) return fakeResponse([read(ref.video_id, 0, 0.5)]);
      return fakeResponse([message({ reading: "세 자리로 가장 많이 [?] 줄어든다. 추정문구 열두 건", underlined: "세 자리로 가장 많이", circled_cell: "20건", feedback: [{ aspect: "핵심 문구", observation: "", message: "근거들을 한마디로 묶어 볼까요?", keywords: ["안전한 길"] }] })]);
    };
    d.getElementById("apiKey").value = "sk-test";
    d.getElementById("applyKey").click();
    d.getElementById("tab-paper").click();
    d.getElementById("cameraOn").click();
    await waitFor(() => !d.getElementById("paperLive").hidden && w.CoachApp.capture && w.CoachApp.capture.running, 5000, "촬영 시작");
    assert(constraints.length === 1 && constraints[0].audio === false && constraints[0].video, "카메라 요청이 오디오 없이 나가지 않았어요: " + JSON.stringify(constraints));
    assert(constraints[0].video.facingMode.ideal === "user" && w.CoachApp.capture.rotated, "기본 앞 카메라 화면을 뒤집지 않았어요.");
    assert(!d.getElementById("cropBox") && !d.getElementById("cropCheck"), "자르기 틀이 남아 있어요.");
    await sleep(1000);
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = "#000"; ctx.fillRect(40 + i * 70, 60, 60, 60);
      await sleep(250);
    }
    await waitFor(() => w.CoachApp.segments.size >= 1, 5000, "글 변화 구간");
    assert(d.getElementById("reviewBanner").hidden, "쓰자마자 검토 배너가 떴어요.");
    await waitFor(() => !d.getElementById("reviewBanner").hidden, 25000, "종이 검토 배너");
    d.getElementById("reviewYes").click();
    assert(d.getElementById("reviewBanner").hidden, "검토를 고른 뒤에도 배너가 남았어요.");
    await waitFor(() => !d.getElementById("readingBlock").hidden, 8000, "종이 전체 피드백");
    const reading = d.getElementById("reading").value;
    assert(reading.includes("[판독 보류]"), "판독 보류가 표시되지 않았어요.");
    assert(/판독 보류\] 1곳/u.test(d.getElementById("holdNote").textContent), "판독 보류 안내가 없어요.");
    const store = w.CoachApp.feedback;
    assert(store.records.length === 0 && store.search("추정문구").length === 0, "확인 전 인식 문구가 기록됐어요.");
    const sent = bodies.filter(b => b.tools).map(b => JSON.stringify(b)).join("");
    assert(!/"audio"\s*:/u.test(sent.replace(/"modalities":\["frames"\]/g, "")), "오디오가 전송됐어요.");
    assert(/video_read_call_output/u.test(sent) && /data:image\/jpeg/u.test(sent), "잘라 낸 프레임이 전송되지 않았어요.");
    d.getElementById("reading").value = "세 자리로 가장 많이 줄어든다.";
    d.getElementById("confirm").click();
    assert(store.records.length === 1 && store.search("추정문구").length === 0, "확인한 글만 남지 않았어요.");
    assert(!d.getElementById("pair").hidden, "확인 후 질문 영역이 열리지 않았어요.");
    const pressed = Array.from(d.querySelectorAll("#cellGrid [aria-pressed=true]")).map(b => b.textContent);
    assert(pressed.length === 1 && pressed[0] === "합계 · 현재 · 20건", "동그라미 칸이 미리 골라지지 않았어요: " + pressed);
    assert(d.getElementById("pickedClaim").textContent === "세 자리로 가장 많이 줄어든다.", "밑줄 문장이 미리 골라지지 않았어요.");
    d.getElementById("askQuestion").click();
    await waitFor(() => !d.getElementById("questionBox").hidden, 5000, "질문");
    assert(d.getElementById("question").textContent === "이 칸으로 줄어드는 양도 알 수 있을까?", "질문이 달라요.");
    assert(d.getElementById("askQuestion").disabled, "질문이 열린 채로 또 받을 수 있어요.");
    d.getElementById("closeQuestion").click();
    assert(!d.getElementById("askQuestion").disabled, "질문을 닫은 뒤에도 받을 수 없어요.");
    d.getElementById("cameraOff").click();
    assert(fakeStream.getTracks().every(track => track.readyState === "ended"), "카메라가 꺼지지 않았어요.");
  });

  await test("추가: 앞 카메라 화면은 180° 돌려 저장하고, 뒤 카메라 화면은 그대로 둔다", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 240;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 320, 240);
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, 80, 60);
    for (const rotate of [true, false]) {
      const capture = Paper.createCapture({ source: canvas, getCrop: () => ({ x: 0, y: 0, width: 320, height: 240 }), store: Core.createSegmentStore(), rotate });
      const url = capture.finalSegment().frames[0].url;
      const topLeft = await brightness(url, 20, 20);
      const bottomRight = await brightness(url, 300, 220);
      if (rotate) assert(topLeft > 200 && bottomRight < 60, "앞 카메라 프레임이 돌아가지 않았어요: " + topLeft + ", " + bottomRight);
      else assert(topLeft < 60 && bottomRight > 200, "뒤 카메라 프레임이 돌아갔어요: " + topLeft + ", " + bottomRight);
    }

    const { w, d } = await loadApp();
    const preview = d.getElementById("preview");
    const front = fakeCamera(w, d, 640, 480);
    d.getElementById("tab-paper").click();
    assert(d.querySelector('input[name="facing"]:checked').value === "user", "기본 카메라가 앞 카메라가 아니에요.");
    d.getElementById("cameraOn").click();
    await waitFor(() => w.CoachApp.capture && w.CoachApp.capture.running, 5000, "앞 카메라 촬영 시작");
    assert(front.constraints[0].video.facingMode.ideal === "user" && front.constraints[0].audio === false, "앞 카메라를 오디오 없이 요청하지 않았어요.");
    assert(w.CoachApp.capture.rotated && preview.classList.contains("rotated"), "앞 카메라 화면을 뒤집지 않았어요.");
    d.getElementById("cameraOff").click();
    assert(!preview.classList.contains("rotated"), "촬영을 멈춘 뒤에도 화면이 뒤집혀 있어요.");

    const rear = fakeCamera(w, d, 640, 480, "environment");
    d.querySelector('input[name="facing"][value="environment"]').click();
    d.getElementById("cameraOn").click();
    await waitFor(() => w.CoachApp.capture && w.CoachApp.capture.running, 5000, "뒤 카메라 촬영 시작");
    assert(rear.constraints[0].video.facingMode.ideal === "environment", "뒤 카메라를 요청하지 않았어요.");
    assert(!w.CoachApp.capture.rotated && !preview.classList.contains("rotated"), "뒤 카메라 화면을 뒤집었어요.");
    d.getElementById("cameraOff").click();
  });

  await test("추가: 넓은 화면 속 작은 손글씨 세 글자도 구간으로 남고, 한 글자씩 나눠 쓴 글은 모아서 본다", async () => {
    const run = async bouts => {
      const canvas = document.createElement("canvas");
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext("2d");
      paperScene(ctx, [], null);
      const segments = [];
      const capture = Paper.createCapture({ source: canvas, getCrop: () => ({ x: 0, y: 0, width: 1280, height: 720 }), store: Core.createSegmentStore(), onSegment: seg => segments.push(seg) });
      capture.start();
      await sleep(1000);
      const counts = [];
      let words = [];
      for (const bout of bouts) {
        const next = words.concat(bout);
        await writeBout(ctx, words, next);
        words = next;
        counts.push(segments.length);
      }
      capture.stop();
      return counts;
    };
    const once = await run([[{ text: "폭염의", x: 270 }]]);
    assert(once[0] === 1, "작은 글씨 세 글자를 쓴 구간이 남지 않았어요: " + once);
    const split = await run([[{ text: "폭", x: 270 }], [{ text: "염", x: 284 }]]);
    assert(split[0] === 0, "한 글자만으로 구간이 남았어요. 모아 보기를 확인할 수 없어요: " + split);
    assert(split[1] === 1, "한 글자씩 나눠 쓴 글이 모이지 않았어요: " + split);
  });

  await test("추가: 종이에서 손만 움직이고 남은 구간이 없어도 20초 조용하면 검토 배너가 뜬다", async () => {
    const { w, d } = await loadApp();
    const { ctx } = fakeCamera(w, d, 640, 480);
    const banner = d.getElementById("reviewBanner");
    d.getElementById("tab-paper").click();
    d.getElementById("cameraOn").click();
    await waitFor(() => w.CoachApp.capture && w.CoachApp.capture.running, 5000, "촬영 시작");
    await sleep(1000);
    for (const x of [100, 160, 220, 280]) {
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = "#888"; ctx.fillRect(x, 120, 200, 200);
      await sleep(250);
    }
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 640, 480);
    const stoppedAt = Date.now();
    await sleep(15000);
    assert(w.CoachApp.segments.size === 0, "손만 지나갔는데 구간이 남았어요.");
    assert(banner.hidden, "20초가 지나기 전에 배너가 떴어요.");
    await waitFor(() => !banner.hidden, 8000, "손이 멈춘 뒤 검토 배너");
    assert(Date.now() - stoppedAt >= 19000, "배너가 너무 일찍 떴어요.");
    d.getElementById("reviewNo").click();
    assert(banner.hidden, "계속 쓴다고 고른 뒤에도 배너가 남았어요.");
    d.getElementById("cameraOff").click();
  });

  await test("추가: 키보드로 쓰다 20초 멈추면 검토 배너가 뜨고, 배너는 글쓰기를 막지 않는다", async () => {
    const { w, d } = await loadApp();
    stubLocal(w, { final: async () => ({ reading: "", feedback: [{ aspect: "근거", observation: "", message: "표의 어느 칸을 썼나요?", keywords: [] }] }) });
    const essay = d.getElementById("essay");
    const banner = d.getElementById("reviewBanner");
    essay.focus();
    let text = "학교 앞 신호등을 늘려야 한다.";
    typeInto(w, essay, text, false);
    await sleep(10000);
    assert(banner.hidden, "20초 전에 배너가 떴어요.");
    text += " 사고가";
    typeInto(w, essay, text, false);
    await sleep(15000);
    assert(banner.hidden, "다시 쓴 뒤 20초가 지나기 전에 배너가 떴어요.");
    await sleep(6000);
    assert(!banner.hidden && banner.textContent.includes("전체 글을 검토하시겠습니까?"), "멈춘 뒤 배너가 뜨지 않았어요.");
    assert(d.activeElement === essay && !essay.readOnly && !essay.disabled, "배너가 입력 칸을 막았어요.");
    text += " 줄었다.";
    typeInto(w, essay, text, false);
    assert(banner.hidden && essay.value === text, "다시 쓰기 시작해도 배너가 남았어요.");
    await sleep(21000);
    assert(!banner.hidden, "두 번째로 멈춘 뒤 배너가 뜨지 않았어요.");
    d.getElementById("reviewNo").click();
    await sleep(22000);
    assert(banner.hidden, "계속 쓴다고 고른 뒤 새 글 없이 배너가 다시 떴어요.");
    assert(d.getElementById("final").hidden, "계속 쓴다고 했는데 검토가 시작됐어요.");
    text += " 그래서";
    const composing = text + " ㄱ";
    typeInto(w, essay, composing, true);
    await sleep(21000);
    assert(banner.hidden, "조합 중인 글자만으로 배너가 떴어요.");
    typeInto(w, essay, text, false);
    await sleep(21000);
    assert(!banner.hidden, "새로 쓴 뒤 멈췄는데 배너가 뜨지 않았어요.");
    d.getElementById("reviewYes").click();
    assert(banner.hidden, "검토를 고른 뒤에도 배너가 남았어요.");
    await waitFor(() => !d.getElementById("readingBlock").hidden, 5000, "배너에서 시작한 전체 피드백");
    assert(d.getElementById("reading").value === text, "검토한 글이 쓴 글과 달라요.");
  });

  await test("추가: 키 없이 예시 질문 문구", async () => {
    assert(Core.localQuestion("세 자리로 가장 많이 줄어든다", "합계 · 현재 · 20건") === "이 칸으로 줄어드는 양도 알 수 있을까?", "예시 질문이 달라요.");
  });

  const failed = results.filter(line => line.startsWith("FAIL")).length;
  document.getElementById("status").textContent = failed ? "실패 " + failed + "개" : "모두 통과 " + results.length + "개";
  document.body.dataset.testsDone = "1";
})();
