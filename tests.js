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
  async function loadApp(page) {
    frame.src = (page || "index.html") + "?run=" + (++loads);
    await waitFor(() => frame.contentWindow.CoachApp && frame.contentWindow.location.search === "?run=" + loads, 15000, "앱 불러오기");
    const w = frame.contentWindow;
    return { w, d: w.document };
  }

  function loadSpeakApp() { return loadApp("speak/index.html"); }

  function teacherSignIn(d, id, password) {
    d.getElementById("teacherOpen").click();
    d.getElementById("teacherId").value = id;
    d.getElementById("teacherPassword").value = password;
    d.getElementById("teacherSignIn").click();
  }

  // The teacher signs in, applies the key and leaves teacher mode before handing over the device.
  function useKey(d, key) {
    teacherSignIn(d, "1234", "1234");
    d.getElementById("apiKey").value = key;
    d.getElementById("applyKey").click();
    d.getElementById("teacherExit").click();
  }

  // Replaces audio playback with a fake that records every play().
  function fakeAudio(w) {
    const plays = [];
    w.Audio = class {
      constructor(src) { this.src = src; }
      addEventListener() {}
      play() { plays.push(this.src); return Promise.resolve(); }
      pause() {}
    };
    return plays;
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

  // Replaces the microphone and the recorder with fakes. Every microphone request is counted.
  function fakeMic(w) {
    const calls = [];
    const tracks = [];
    const devices = {
      getUserMedia: async constraints => {
        calls.push(JSON.parse(JSON.stringify(constraints)));
        const track = { kind: "audio", stopped: false, stop() { this.stopped = true; } };
        tracks.push(track);
        return { getTracks: () => [track], getVideoTracks: () => [], getAudioTracks: () => [track], removeTrack() {} };
      }
    };
    Object.defineProperty(w.navigator, "mediaDevices", { configurable: true, value: devices });
    w.MediaRecorder = class {
      constructor(stream, options) { this.mimeType = (options && options.mimeType) || "audio/webm"; this.state = "inactive"; }
      static isTypeSupported(type) { return type.startsWith("audio/webm"); }
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        const blob = new w.Blob(["fake-audio"], { type: this.mimeType });
        w.setTimeout(() => { if (this.ondataavailable) this.ondataavailable({ data: blob }); if (this.onstop) this.onstop(); }, 0);
      }
    };
    return { calls, tracks };
  }

  function press(w, element) {
    element.dispatchEvent(new w.PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 1, button: 0, pointerType: "touch" }));
  }

  function lift(w, element) {
    element.dispatchEvent(new w.PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 1, button: 0, pointerType: "touch" }));
  }

  // Transcription answers come from `texts` in order; each waits for `delay(n)` ms first.
  // Responses API calls are recorded in `bodies` and answered as hints or final feedback.
  // Coach voice requests are recorded in `speeches`. options.hintDelay and options.speechDelay(n) slow them down.
  function speechServer(w, texts, delay, options) {
    const opts = options || {};
    const transcriptions = [];
    const bodies = [];
    const speeches = [];
    const wait = ms => ms ? new Promise(resolve => w.setTimeout(resolve, ms)) : Promise.resolve();
    w.fetch = async (url, init) => {
      if (String(url).includes("/audio/speech")) {
        const index = speeches.length;
        speeches.push(JSON.parse(init.body));
        await wait(opts.speechDelay ? opts.speechDelay(index) : 0);
        return { ok: true, status: 200, blob: async () => new w.Blob(["ID3"], { type: "audio/mpeg" }) };
      }
      if (String(url).includes("/audio/transcriptions")) {
        const index = transcriptions.length;
        transcriptions.push(init);
        const hold = delay ? delay(index) : 0;
        if (hold && typeof hold.then === "function") await hold;
        else await wait(hold);
        return { ok: true, status: 200, json: async () => ({ text: texts[index] || "", languages: [{ code: "ko" }] }) };
      }
      const body = JSON.parse(init.body);
      bodies.push(body);
      await wait(opts.hintDelay || 0);
      if (/다 마쳤다/u.test(JSON.stringify(body))) {
        return fakeResponse([message({ reading: "", underlined: "", circled_cell: "", feedback: [{ aspect: "근거", observation: "표의 숫자를 말했어요.", message: "그 숫자가 주장을 어떻게 받치나요?", keywords: [] }] })]);
      }
      return fakeResponse([message({ reading: "", finished: false, hint: { aspect: "근거", message: "표에서 숫자 하나를 더 찾아볼까요?", keywords: [] } })]);
    };
    return { transcriptions, bodies, speeches };
  }

  async function speak(w, talk, ms) {
    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording, 3000, "녹음 시작");
    await sleep(ms);
    lift(w, talk);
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
    useKey(d, "sk-test");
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

  await test("추가: 쓰기 앱은 마이크를 요청하지 않고 말하기 화면도 없다", async () => {
    const { w, d } = await loadApp();
    assert(!d.getElementById("talk") && !d.getElementById("tab-speech") && !d.getElementById("dialectHelp"), "쓰기 앱에 말하기 화면이 남아 있어요.");
    assert(!w.SpeechCoach && !d.querySelector('script[src*="speech"]'), "쓰기 앱이 말하기 코드를 불러와요.");
    const { constraints, stream } = fakeCamera(w, d, 640, 480);
    typeInto(w, d.getElementById("essay"), "학교 앞 신호등을 늘려야 한다.", false);
    d.getElementById("tab-paper").click();
    d.getElementById("cameraOn").click();
    await waitFor(() => w.CoachApp.capture && w.CoachApp.capture.running, 5000, "촬영 시작");
    d.getElementById("tab-nodevice").click();
    d.getElementById("tab-keyboard").click();
    assert(constraints.length === 1 && constraints.every(c => c.audio === false), "쓰기 앱이 마이크를 요청했어요: " + JSON.stringify(constraints));
    assert(stream.getTracks().every(track => track.readyState === "ended"), "탭을 옮겨도 카메라가 켜져 있어요.");
  });

  await test("추가: 말하기 앱은 카메라를 요청하지 않고 종이 촬영 화면도 없다", async () => {
    const { w, d } = await loadSpeakApp();
    assert(d.body.classList.contains("speak") && d.title.includes("말하기"), "말하기 앱 화면이 아니에요.");
    assert(!d.getElementById("cameraOn") && !d.getElementById("preview") && !d.getElementById("essay") && !d.querySelector('[role="tab"]'), "말하기 앱에 쓰기 화면이 남아 있어요.");
    assert(!w.PaperCapture && !d.querySelector('script[src*="paper"]'), "말하기 앱이 촬영 코드를 불러와요.");
    const mic = fakeMic(w);
    speechServer(w, ["말하기 앱에서 한 말"]);
    useKey(d, "sk-test");
    await speak(w, d.getElementById("talk"), 1000);
    await waitFor(() => d.querySelector("#utterances textarea"), 3000, "받아쓴 말");
    assert(mic.calls.length === 1 && mic.calls.every(c => c.video === false && c.audio), "말하기 앱이 카메라를 요청했어요: " + JSON.stringify(mic.calls));
  });

  await test("추가: 말하기 앱은 키가 없으면 마이크를 켜지 않고, 누르는 동안만 녹음하며, 받아쓰기가 끝나면 녹음을 지운다", async () => {
    const { w, d } = await loadSpeakApp();
    const mic = fakeMic(w);
    let release = null;
    const held = new Promise(resolve => { release = resolve; });
    const server = speechServer(w, ["학교 앞에 차가 많다.", "두 번째 말", "세 번째 말"], index => index === 0 ? held : 0);
    const talk = d.getElementById("talk");
    const status = d.getElementById("talkStatus");
    assert(talk.disabled && !d.getElementById("talkLock").hidden, "키 없이 말하기 버튼이 켜져 있어요.");
    press(w, talk); await sleep(800); lift(w, talk);
    assert(mic.calls.length === 0, "키 없이 마이크를 요청했어요.");

    useKey(d, "sk-test");
    assert(!talk.disabled && d.getElementById("talkLock").hidden, "키를 적용해도 말하기 버튼이 잠겨 있어요.");
    await sleep(500);
    assert(mic.calls.length === 0, "버튼을 누르기 전에 마이크를 요청했어요.");

    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording && mic.calls.length === 1, 3000, "녹음 시작");
    assert(mic.calls[0].audio && mic.calls[0].video === false, "마이크만 요청하지 않았어요: " + JSON.stringify(mic.calls[0]));
    assert(talk.classList.contains("recording"), "녹음 중 표시가 없어요.");
    await sleep(1500);
    lift(w, talk);
    await waitFor(() => server.transcriptions.length === 1, 3000, "받아쓰기 요청");
    assert(mic.tracks.every(track => track.stopped) && !w.CoachApp.speech.recording, "손을 뗀 뒤에도 마이크가 켜져 있어요.");
    const form = server.transcriptions[0].body;
    assert(server.transcriptions[0].headers.Authorization === "Bearer sk-test", "키가 실리지 않았어요.");
    assert(form.get("model") === "gpt-transcribe", "받아쓰기 모델이 달라요: " + form.get("model"));
    assert(form.getAll("languages[]").join() === "ko", "언어 힌트가 달라요.");
    assert(/부산·경상도/u.test(form.get("prompt")) && /\[판독 보류\]/u.test(form.get("prompt")), "사투리 도움 설명이 빠졌어요: " + form.get("prompt"));
    assert(form.getAll("keywords[]").includes("후문 삼거리"), "과제 표의 낱말이 빠졌어요: " + form.getAll("keywords[]"));
    assert(form.get("file") && form.get("file").size > 0 && /\.webm$/u.test(form.get("file").name), "녹음 파일이 실리지 않았어요.");
    assert(w.CoachApp.speech.heldAudio === 1, "받아쓰는 동안 붙잡은 녹음 수가 달라요: " + w.CoachApp.speech.heldAudio);
    release();
    await waitFor(() => d.querySelector("#utterances textarea"), 3000, "받아쓴 말");
    assert(w.CoachApp.speech.heldAudio === 0, "받아쓰기가 끝났는데 녹음이 남아 있어요.");
    let stored = 0;
    try { stored = w.localStorage.length + w.sessionStorage.length; } catch (error) { stored = 0; }
    assert(stored === 0, "기기 저장소에 무언가 남았어요.");

    press(w, talk); await sleep(200); lift(w, talk); await sleep(300);
    assert(server.transcriptions.length === 1 && /너무 짧아서/u.test(status.textContent), "짧게 누른 녹음이 전송됐어요.");

    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording, 3000, "긴 녹음 시작");
    await sleep(61000);
    await waitFor(() => server.transcriptions.length === 2, 3000, "60초 자동 멈춤");
    assert(!w.CoachApp.speech.recording && mic.tracks.every(track => track.stopped), "60초가 지나도 녹음이 이어졌어요.");
    lift(w, talk);
    await sleep(300);
    assert(server.transcriptions.length === 2, "60초 뒤 손을 뗄 때 한 번 더 보냈어요.");

    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording, 3000, "화면을 벗어나기 전 녹음");
    w.CoachApp.pause();
    await sleep(300);
    assert(!w.CoachApp.speech.recording && mic.tracks.every(track => track.stopped) && server.transcriptions.length === 2, "앱이 화면을 벗어나도 녹음이 이어지거나 전송됐어요.");
  });

  await test("추가: 확인하지 않은 받아쓰기는 기록·검색·힌트에 들어가지 않고, 고친 낱말은 다음 받아쓰기 힌트가 된다", async () => {
    const S = window.SpeechCoach;
    const found = S.gloss("차가 억수로 마이 다닌다 아이가.").map(item => item.dialect + "=" + item.standard);
    assert(found.includes("억수로=매우") && found.includes("마이=많이") && found.some(item => item.startsWith("아이가=")), "사투리 풀이가 달라요: " + found);
    assert(S.gloss("마이크를 켰다. 이모가 왔다. 부모님").length === 0, "표준어 낱말을 사투리로 풀었어요.");
    assert(S.learnWords("후믄 삼거리에 차가", "후문 삼거리에 차가").join() === "후문", "고친 낱말을 찾지 못했어요.");
    const cleaned = S.keywords({ table: "구분,지난해\n<정문>\n앞,1" }, ["줄\n바꿈"], true);
    assert(cleaned.every(word => !/[<>\r\n]/u.test(word)), "허용되지 않는 문자가 키워드에 남았어요: " + cleaned);
    assert(!/부산/u.test(S.transcriptionPrompt({ topic: "x" }, false)) && S.keywords({ table: "" }, ["후문"], false).length === 0, "도움을 꺼도 사투리 설명이나 고친 낱말이 실려요.");

    const { w, d } = await loadSpeakApp();
    fakeMic(w);
    const server = speechServer(w, [
      "후믄 삼거리에 차가 억수로 마이 다닌다 아이가 [불분명]",
      "버릴 말 비밀문구",
      "그래서 신호등을 늘려야 합니다 끝.",
      "도움 끈 뒤의 말"
    ]);
    useKey(d, "sk-test");
    const talk = d.getElementById("talk");

    await speak(w, talk, 1000);
    await waitFor(() => d.querySelectorAll("#utterances textarea").length === 1, 3000, "첫 받아쓰기");
    await speak(w, talk, 1000);
    await waitFor(() => d.querySelectorAll("#utterances textarea").length === 2, 3000, "두 번째 받아쓰기");
    const cards = d.querySelectorAll("#utterances .utterance");
    const first = cards[0];
    assert(first.querySelector("textarea").value.includes("[판독 보류]"), "애매한 곳이 판독 보류로 남지 않았어요.");
    assert(/\[판독 보류\] 1곳/u.test(first.textContent), "판독 보류 안내가 없어요.");
    assert(/억수로 → 매우/u.test(first.textContent) && /사투리 풀이/u.test(first.textContent), "사투리 풀이가 보이지 않아요.");
    const store = w.CoachApp.feedback;
    assert(store.records.length === 0 && store.search("억수로").length === 0 && store.search("비밀문구").length === 0, "확인 전 받아쓰기가 기록됐어요.");
    d.getElementById("search").value = "억수로";
    d.getElementById("search").dispatchEvent(new w.Event("input"));
    assert(/찾는 문장이 없어요/u.test(d.getElementById("records").textContent), "교사 기록에 확인 전 받아쓰기가 보였어요.");
    await sleep(2000);
    assert(server.bodies.length === 0, "확인 전에 분석 요청이 나갔어요.");

    Array.from(cards[1].querySelectorAll("button")).find(b => b.textContent === "버리기").click();
    assert(d.querySelectorAll("#utterances .utterance").length === 1, "버린 받아쓰기가 남았어요.");
    first.querySelector("textarea").value = "후문 삼거리에 차가 억수로 마이 다닌다 아이가.";
    Array.from(first.querySelectorAll("button")).find(b => b.textContent === "확인했어요").click();
    assert(w.CoachApp.speech.spoken.join() === "후문 삼거리에 차가 억수로 마이 다닌다 아이가.", "확인한 말이 쌓이지 않았어요.");
    assert(w.CoachApp.speech.learned.includes("후문"), "고친 낱말을 익히지 않았어요: " + w.CoachApp.speech.learned);
    await waitFor(() => server.bodies.length === 1, 5000, "확인 후 힌트 요청");
    const hintText = JSON.stringify(server.bodies[0]);
    assert(hintText.includes("후문 삼거리에 차가 억수로") && hintText.includes("방언, 억양, 말투는 고칠 점으로 말하지 않는다") && hintText.includes("억수로=매우"), "힌트 요청에 확인한 말이나 사투리 규칙이 빠졌어요.");
    assert(!hintText.includes("비밀문구") && !hintText.includes("후믄"), "버리거나 고치기 전 말이 힌트 요청에 들어갔어요.");
    await waitFor(() => /표에서 숫자 하나를/u.test(d.getElementById("hints").textContent), 3000, "말하기 힌트 표시");
    assert(store.records.length === 0, "다 말하기 전에 기록됐어요.");

    await speak(w, talk, 1000);
    await waitFor(() => server.transcriptions.length === 3, 3000, "세 번째 받아쓰기 요청");
    assert(server.transcriptions[2].body.getAll("keywords[]").includes("후문"), "고친 낱말이 다음 받아쓰기 힌트에 없어요.");
    await waitFor(() => d.querySelectorAll("#utterances textarea").length === 1, 3000, "세 번째 받아쓰기");
    Array.from(d.querySelectorAll("#utterances button")).find(b => b.textContent === "확인했어요").click();
    await waitFor(() => !d.getElementById("readingBlock").hidden, 5000, "끝이라고 말한 뒤 전체 피드백");
    const reading = d.getElementById("reading").value;
    assert(reading === "후문 삼거리에 차가 억수로 마이 다닌다 아이가. 그래서 신호등을 늘려야 합니다", "전체 피드백에 쓴 말이 달라요: " + reading);
    assert(JSON.stringify(server.bodies[server.bodies.length - 1]).includes("학생이 다 말한 내용"), "전체 피드백이 말하기로 요청되지 않았어요.");
    assert(store.records.length === 0, "전체 피드백을 확인하기 전에 기록됐어요.");
    d.getElementById("confirm").click();
    assert(store.records.length === 1 && store.search("신호등").length === 1 && store.search("비밀문구").length === 0, "확인한 말만 기록되지 않았어요.");

    d.getElementById("dialectHelp").checked = false;
    await speak(w, talk, 1000);
    await waitFor(() => server.transcriptions.length === 4, 3000, "도움 끈 받아쓰기 요청");
    const plain = server.transcriptions[3].body;
    assert(!/부산/u.test(plain.get("prompt")) && !plain.getAll("keywords[]").includes("후문"), "도움을 꺼도 사투리 설명이나 고친 낱말이 실렸어요.");
  });

  await test("추가: 받아쓰기가 31초 늦어도 말하기 버튼과 다른 말 확인이 멈추지 않는다", async () => {
    const { w, d } = await loadSpeakApp();
    const mic = fakeMic(w);
    const server = speechServer(w, ["늦게 온 첫 번째 말", "두 번째 말이에요."], index => index === 0 ? 31000 : 0);
    useKey(d, "sk-test");
    const talk = d.getElementById("talk");
    const startedAt = Date.now();
    await speak(w, talk, 1000);
    await waitFor(() => server.transcriptions.length === 1, 3000, "첫 받아쓰기 요청");
    assert(/받아쓰는 중/u.test(d.getElementById("utterances").textContent), "받아쓰는 중 표시가 없어요.");
    const before = Date.now();
    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording, 1000, "기다리는 동안 다시 녹음");
    assert(Date.now() - before < 500, "기다리는 동안 버튼이 늦게 반응했어요.");
    await sleep(1000);
    lift(w, talk);
    await waitFor(() => server.transcriptions.length === 2 && d.querySelectorAll("#utterances textarea").length === 1, 3000, "두 번째 받아쓰기");
    assert(mic.calls.length === 2 && w.CoachApp.speech.heldAudio === 1, "기다리는 동안 붙잡은 녹음 수가 달라요: " + w.CoachApp.speech.heldAudio);
    const second = d.querySelector("#utterances textarea");
    second.value = "두 번째 말이에요. 고쳤어요.";
    const t0 = Date.now();
    Array.from(d.querySelectorAll("#utterances button")).find(b => b.textContent === "확인했어요").click();
    assert(Date.now() - t0 < 200 && w.CoachApp.speech.spoken.join() === "두 번째 말이에요. 고쳤어요.", "기다리는 동안 다른 말을 확인하지 못했어요.");
    await waitFor(() => server.bodies.length === 1, 5000, "기다리는 동안 힌트 요청");
    await waitFor(() => Array.from(d.querySelectorAll("#utterances textarea")).some(a => a.value === "늦게 온 첫 번째 말"), 40000, "늦게 온 받아쓰기");
    assert(Date.now() - startedAt >= 31000, "늦은 받아쓰기가 너무 일찍 왔어요.");
    assert(w.CoachApp.speech.heldAudio === 0, "모든 받아쓰기가 끝났는데 녹음이 남았어요.");
  });

  await test("추가: 교사 모드는 아이디·비밀번호 1234로만 들어가고, 교사 설정·기록과 API 키 적용은 교사 모드에서만 된다", async () => {
    const { w, d } = await loadApp();
    const settings = d.getElementById("settings");
    const record = d.getElementById("record");
    const banner = d.getElementById("teacherBanner");
    const engine = d.getElementById("engine");
    assert(settings.hidden && record.hidden && banner.hidden && !d.getElementById("teacherOpen").hidden, "학생 화면에 교사 설정이나 기록이 보여요.");
    d.getElementById("apiKey").value = "sk-student";
    d.getElementById("applyKey").click();
    assert(!engine.classList.contains("on"), "교사 모드가 아닌데 키가 적용됐어요.");
    teacherSignIn(d, "1234", "0000");
    assert(settings.hidden && record.hidden && banner.hidden, "틀린 비밀번호로 교사 모드가 열렸어요.");
    assert(/맞지 않아요/u.test(d.getElementById("teacherError").textContent) && d.getElementById("teacherPassword").value === "", "틀렸다는 안내가 없거나 비밀번호가 남았어요.");
    teacherSignIn(d, "0000", "1234");
    assert(settings.hidden && banner.hidden, "틀린 아이디로 교사 모드가 열렸어요.");
    teacherSignIn(d, "1234", "1234");
    assert(!settings.hidden && settings.open && !record.hidden && !banner.hidden, "교사 모드가 열리지 않았어요.");
    assert(d.getElementById("teacherOpen").hidden && d.getElementById("teacherLogin").hidden, "교사 모드에서 로그인 창이 남았어요.");
    assert(/학생에게 기기를 넘기기 전에/u.test(banner.textContent) && d.getElementById("teacherExit"), "교사 모드 배너가 없어요.");
    d.getElementById("apiKey").value = "sk-teacher";
    d.getElementById("applyKey").click();
    assert(engine.classList.contains("on"), "교사 모드에서 키가 적용되지 않았어요.");
    d.getElementById("teacherExit").click();
    assert(settings.hidden && record.hidden && banner.hidden && !d.getElementById("teacherOpen").hidden, "교사 모드를 나가도 교사 화면이 남았어요.");
    assert(engine.classList.contains("on"), "교사 모드를 나가자 키가 사라졌어요.");
    assert(d.getElementById("teacherId").value === "" && d.getElementById("teacherPassword").value === "", "입력한 아이디나 비밀번호가 남았어요.");
    d.getElementById("clearKey").click();
    assert(engine.classList.contains("on"), "교사 모드가 아닌데 키가 지워졌어요.");

    const speak = await loadSpeakApp();
    const sd = speak.d;
    assert(sd.getElementById("settings").hidden && sd.getElementById("record").hidden, "말하기 앱 학생 화면에 교사 설정이 보여요.");
    sd.getElementById("apiKey").value = "sk-x";
    sd.getElementById("applyKey").click();
    assert(sd.getElementById("talk").disabled, "말하기 앱에서 교사 모드 없이 키가 적용됐어요.");
    teacherSignIn(sd, "1234", "1234");
    assert(!sd.getElementById("teacherBanner").hidden && !sd.getElementById("settings").hidden, "말하기 앱 교사 모드가 열리지 않았어요.");
  });

  await test("추가: 말하기 코치는 AI 표시와 함께 부산 말씨 목소리로 읽고, 녹음 중에는 말하지 않는다", async () => {
    const { w, d } = await loadSpeakApp();
    fakeMic(w);
    const plays = fakeAudio(w);
    const server = speechServer(w, ["학교 앞에 차가 많아요.", "두 번째 말"], null, { hintDelay: 3000, speechDelay: index => index === 2 ? 2000 : 0 });
    const avatar = d.getElementById("avatar");
    const line = d.getElementById("coachLine");
    assert(avatar && avatar.muted && /avatar\.jpg$/u.test(avatar.poster), "아바타 영상이 없거나 소리가 켜져 있어요.");
    assert(/AI로 만든 영상과 목소리/u.test(d.getElementById("coach").textContent), "AI로 만든 영상·목소리 표시가 없어요.");
    await sleep(500);
    assert(server.speeches.length === 0, "키 없이 목소리를 요청했어요.");

    useKey(d, "sk-test");
    await waitFor(() => server.speeches.length === 1 && plays.length === 1, 3000, "인사 목소리");
    const greet = server.speeches[0];
    assert(greet.model === "gpt-4o-mini-tts" && /부산/u.test(greet.instructions) && greet.input === line.textContent, "인사 목소리 요청이 달라요: " + JSON.stringify(greet));

    const talk = d.getElementById("talk");
    await speak(w, talk, 1000);
    await waitFor(() => d.querySelector("#utterances textarea"), 3000, "받아쓴 말");
    Array.from(d.querySelectorAll("#utterances button")).find(b => b.textContent === "확인했어요").click();
    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording, 3000, "힌트를 기다리며 녹음");
    await waitFor(() => /표에서 숫자 하나를/u.test(line.textContent), 6000, "녹음 중 도착한 힌트");
    await sleep(500);
    assert(server.speeches.length === 1 && plays.length === 1, "녹음 중에 코치 목소리를 냈어요.");
    lift(w, talk);
    await waitFor(() => d.querySelectorAll("#utterances textarea").length === 1, 3000, "두 번째 받아쓰기");
    await sleep(500);
    assert(server.speeches.length === 1, "녹음이 끝난 뒤 지난 힌트를 저절로 읽었어요.");

    d.getElementById("voiceAgain").click();
    await waitFor(() => server.speeches.length === 2 && plays.length === 2, 3000, "다시 듣기");
    assert(server.speeches[1].input.includes("표에서 숫자 하나를"), "다시 듣기가 다른 말을 읽었어요.");

    d.getElementById("voiceAgain").click();
    await waitFor(() => server.speeches.length === 3, 3000, "느린 목소리 요청");
    press(w, talk);
    await waitFor(() => w.CoachApp.speech.recording, 3000, "목소리를 기다리며 녹음");
    await sleep(2500);
    assert(plays.length === 2, "녹음을 시작했는데 늦게 온 목소리를 틀었어요.");
    lift(w, talk);

    const toggle = d.getElementById("voiceOn");
    toggle.checked = false;
    toggle.dispatchEvent(new w.Event("change"));
    d.getElementById("voiceAgain").click();
    await sleep(500);
    assert(server.speeches.length === 3, "목소리를 꺼도 요청했어요.");
  });

  await test("추가: 키 없이 예시 질문 문구", async () => {
    assert(Core.localQuestion("세 자리로 가장 많이 줄어든다", "합계 · 현재 · 20건") === "이 칸으로 줄어드는 양도 알 수 있을까?", "예시 질문이 달라요.");
  });

  const failed = results.filter(line => line.startsWith("FAIL")).length;
  document.getElementById("status").textContent = failed ? "실패 " + failed + "개" : "모두 통과 " + results.length + "개";
  document.body.dataset.testsDone = "1";
})();
