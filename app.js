(function () {
  "use strict";

  // Writing app: keyboard, paper (camera only) and no-device guidance. No microphone anywhere.
  const Core = window.CoachCore;
  const Paper = window.PaperCapture;
  const HINT_DELAY_MS = 1500;
  const END_MARK = /\(끝\)\s*$/u;

  const segments = Core.createSegmentStore();
  const history = Core.createHistory();
  const local = { lastSentences: "", lastText: "", finishedText: null };
  let capture = null;

  const ui = window.CoachUI.create({
    noun: "글",
    keepGoing: "계속 써도 돼요",
    defaultSource: "keyboard",
    segments,
    renderFrame: Paper.renderFrame,
    engineText: on => on
      ? "AI 분석 켜짐(" + Core.MODEL + "). 쓰는 중 바뀐 문장과 종이의 변화 구간이 OpenAI로 전송돼요."
      : "AI 분석 꺼짐. 키보드 글에는 기기 안에서 만든 예시 힌트(AI 분석 아님)를 보여 줘요. 종이 글은 분석하지 않아요. 선생님이 교사 모드에서 AI 분석을 켤 수 있어요.",
    onHintResult: (result, job) => {
      if (result.finished && job.segmentId && !$("paperLive").hidden) ui.startFinal("paper");
    },
    canShowBanner: source => source !== "paper" || Boolean(capture),
    buildFinal: source => {
      if (source === "paper") {
        if (!capture) return { error: "촬영 중일 때만 종이 글을 살펴볼 수 있어요." };
        if (!ui.aiOn()) return { error: "종이 글을 살펴보려면 선생님이 교사 모드에서 API 키를 적용해야 해요." };
        const segment = capture.finalSegment();
        return { job: { assignment: ui.assignment(), text: "", segmentId: segment.id } };
      }
      const text = essay.value.replace(END_MARK, "").trim();
      if (!text) return { error: "아직 쓴 글이 없어요." };
      return { job: { assignment: ui.assignment(), text } };
    }
  });
  const $ = ui.$;

  /* Tabs */

  const tabs = ["keyboard", "paper", "nodevice"];
  function selectTab(name) {
    tabs.forEach(tab => {
      const selected = tab === name;
      $("tab-" + tab).setAttribute("aria-selected", String(selected));
      $(tab).hidden = !selected;
    });
    if (name !== "paper") stopCamera();
    ui.resetIdle();
  }
  tabs.forEach(tab => $("tab-" + tab).addEventListener("click", () => selectTab(tab)));

  /* Keyboard: only this editor, only finished syllables */

  const essay = $("essay");
  let hintTimer = null;

  function onEssayChange() {
    if (history.composing) return;
    const text = essay.value;
    history.commit(text);
    if (text !== local.lastText) {
      local.lastText = text;
      ui.noteActivity("keyboard", true);
    }
    if (END_MARK.test(text)) {
      if (local.finishedText !== text) {
        local.finishedText = text;
        ui.startFinal("keyboard");
      }
      return;
    }
    const done = Core.completedSentences(text).join("\n");
    if (!done || done === local.lastSentences) return;
    local.lastSentences = done;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => ui.hintQueue.push({ assignment: ui.assignment(), text: done }), HINT_DELAY_MS);
  }

  essay.addEventListener("compositionstart", () => history.startComposition());
  essay.addEventListener("compositionend", () => {
    history.endComposition();
    onEssayChange();
  });
  essay.addEventListener("input", event => {
    ui.noteActivity("keyboard", false);
    if (event.isComposing) return;
    onEssayChange();
  });
  $("finishKeyboard").addEventListener("click", () => ui.startFinal("keyboard"));

  /* Paper: camera only, no microphone */

  const preview = $("preview");
  let stream = null;
  let statusTimer = null;

  function updatePaperStatus() {
    $("paperStatus").textContent = "글이 바뀐 구간 " + segments.size + "개를 이 기기에 보관 중이에요. 각 구간은 10분이 지나면 지워져요."
      + (ui.aiOn() ? "" : " AI 분석이 꺼져 있어 힌트는 뜨지 않아요.");
  }

  function startCapture(rotate) {
    capture = Paper.createCapture({
      source: preview,
      getCrop: () => ({ x: 0, y: 0, width: preview.videoWidth, height: preview.videoHeight }),
      store: segments,
      rotate,
      // Any hand movement counts, so the review banner can appear even when
      // the change was too small to keep as a segment.
      onActivity: () => ui.noteActivity("paper", true),
      onSegment: segment => {
        updatePaperStatus();
        if (ui.aiOn()) ui.hintQueue.push({ assignment: ui.assignment(), text: "", segmentId: segment.id });
      }
    });
    capture.start();
    updatePaperStatus();
    statusTimer = setInterval(updatePaperStatus, 5000);
  }

  function chosenFacing() {
    const picked = document.querySelector('input[name="facing"]:checked');
    return picked ? picked.value : "user";
  }

  $("cameraOn").addEventListener("click", async () => {
    const devices = navigator.mediaDevices;
    if (!devices || typeof devices.getUserMedia !== "function") {
      alert("이 브라우저에서는 카메라를 쓸 수 없어요. 키보드로 쓰기나 기기 없이 쓰기를 이용해 주세요.");
      return;
    }
    const facing = chosenFacing();
    try {
      stream = await devices.getUserMedia({
        video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
    } catch (error) {
      alert("카메라를 켜지 못했어요. 카메라 권한을 확인해 주세요.");
      return;
    }
    stream.getAudioTracks().forEach(track => { track.stop(); stream.removeTrack(track); });
    // Trust the camera the device actually gave us; fall back to the choice.
    const track = stream.getVideoTracks()[0];
    const settings = track && typeof track.getSettings === "function" ? track.getSettings() : {};
    const actual = settings.facingMode === "user" || settings.facingMode === "environment" ? settings.facingMode : facing;
    const rotate = actual === "user";
    preview.classList.toggle("rotated", rotate);
    $("paperSetup").hidden = true;
    $("paperLive").hidden = false;
    preview.srcObject = stream;
    try { await preview.play(); } catch (error) { /* autoplay is allowed for muted video */ }
    if (!preview.videoWidth) await new Promise(resolve => preview.addEventListener("loadedmetadata", resolve, { once: true }));
    if (!stream) return;
    startCapture(rotate);
  });

  function stopCamera() {
    if (capture) capture.stop();
    capture = null;
    clearInterval(statusTimer);
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    preview.srcObject = null;
    preview.classList.remove("rotated");
    $("paperSetup").hidden = false;
    $("paperLive").hidden = true;
    if (ui.idle.source === "paper") ui.resetIdle();
  }

  $("cameraOff").addEventListener("click", stopCamera);
  $("finishPaper").addEventListener("click", () => ui.startFinal("paper"));
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopCamera(); });
  setInterval(() => segments.purge(), 15000);

  ui.init();
  selectTab("keyboard");

  window.CoachApp = {
    history,
    segments,
    feedback: ui.state.feedback,
    get capture() { return capture; },
    get hintBusy() { return ui.hintQueue.busy; },
    pause() { stopCamera(); }
  };
})();
