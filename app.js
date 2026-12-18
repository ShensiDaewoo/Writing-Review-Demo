(function () {
  "use strict";

  const Core = window.CoachCore;
  const Paper = window.PaperCapture;
  const $ = id => document.getElementById(id);

  const DEFAULT_TOPIC = "등하굣길을 더 안전하게 만들자";
  const DEFAULT_TABLE = "구분,지난해,현재\n정문 앞,14건,9건\n후문 삼거리,10건,6건\n체육관 옆길,7건,5건\n합계,31건,20건";
  const HINT_DELAY_MS = 1500;
  const MAX_HINTS = 6;
  const END_MARK = /\(끝\)\s*$/u;

  const state = {
    apiKey: "",
    openai: null,
    segments: Core.createSegmentStore(),
    feedback: Core.createFeedbackStore(),
    history: Core.createHistory(),
    lastSentences: "",
    finishedText: null,
    pairPrefill: null,
    claim: null,
    cell: null,
    asking: false
  };

  function assignment() {
    return { topic: $("topic").value.trim(), table: $("table").value.trim() };
  }

  function analyzer() {
    if (state.apiKey) {
      if (!state.openai) {
        state.openai = Core.createOpenAIAnalyzer({ apiKey: state.apiKey, segments: state.segments, renderFrame: Paper.renderFrame });
      }
      return state.openai;
    }
    return Core.createLocalAnalyzer();
  }

  function aiOn() { return Boolean(state.apiKey); }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function chips(keywords) {
    const list = element("div", "chips");
    (keywords || []).forEach(word => list.append(element("span", "chip", word)));
    return list;
  }

  /* Engine status and API key */

  function updateEngine() {
    $("engine").textContent = aiOn()
      ? "AI 분석 켜짐(" + Core.MODEL + "). 쓰는 중 바뀐 문장과 종이의 변화 구간이 OpenAI로 전송돼요."
      : "AI 분석 꺼짐. 키보드 글에는 기기 안에서 만든 예시 힌트(AI 분석 아님)를 보여 줘요. 종이 글은 분석하지 않아요.";
    $("engine").classList.toggle("on", aiOn());
  }

  $("applyKey").addEventListener("click", () => {
    state.apiKey = $("apiKey").value.trim();
    $("apiKey").value = "";
    state.openai = null;
    updateEngine();
  });
  $("clearKey").addEventListener("click", () => {
    state.apiKey = "";
    state.openai = null;
    $("apiKey").value = "";
    updateEngine();
  });

  /* Tabs */

  const tabs = ["keyboard", "paper", "nodevice"];
  function selectTab(name) {
    tabs.forEach(tab => {
      const selected = tab === name;
      $("tab-" + tab).setAttribute("aria-selected", String(selected));
      $(tab).hidden = !selected;
    });
    if (name !== "paper") stopCamera();
  }
  tabs.forEach(tab => $("tab-" + tab).addEventListener("click", () => selectTab(tab)));

  /* Hints while writing: never block, newest wins */

  function addHint(hint, local) {
    const list = $("hints");
    const top = list.firstElementChild;
    if (top && top.dataset.key === hint.aspect + hint.message) return;
    const item = element("li", "hint");
    item.dataset.key = hint.aspect + hint.message;
    const head = element("div", "hint-head");
    head.append(element("span", "aspect", hint.aspect));
    if (local) head.append(element("span", "tag", "예시 힌트 · AI 분석 아님"));
    const close = element("button", "link", "닫기");
    close.type = "button";
    close.addEventListener("click", () => { item.remove(); syncHintsEmpty(); });
    head.append(close);
    item.append(head, element("p", "", hint.message));
    if (hint.keywords && hint.keywords.length) item.append(chips(hint.keywords));
    list.prepend(item);
    while (list.children.length > MAX_HINTS) list.lastElementChild.remove();
    syncHintsEmpty();
  }

  function syncHintsEmpty() {
    $("hintsEmpty").hidden = $("hints").children.length > 0;
  }

  const hintQueue = Core.createLatestQueue(
    job => {
      const engine = analyzer();
      if (job.segmentId && engine.kind !== "openai") return Promise.resolve({ hints: [] });
      return engine.hint(job).then(result => Object.assign({ local: engine.kind !== "openai" }, result));
    },
    (result, job) => {
      result.hints.forEach(hint => addHint(hint, result.local));
      if (result.finished && job.segmentId && !$("paperLive").hidden) startFinal("paper");
    },
    error => { $("hintsEmpty").hidden = false; $("hintsEmpty").textContent = "힌트를 받지 못했어요: " + error.message; }
  );

  /* Keyboard: only this editor, only finished syllables */

  const essay = $("essay");
  let hintTimer = null;

  function onEssayChange() {
    if (state.history.composing) return;
    const text = essay.value;
    state.history.commit(text);
    if (END_MARK.test(text)) {
      if (state.finishedText !== text) {
        state.finishedText = text;
        startFinal("keyboard");
      }
      return;
    }
    const done = Core.completedSentences(text).join("\n");
    if (!done || done === state.lastSentences) return;
    state.lastSentences = done;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hintQueue.push({ assignment: assignment(), text: done }), HINT_DELAY_MS);
  }

  essay.addEventListener("compositionstart", () => state.history.startComposition());
  essay.addEventListener("compositionend", () => {
    state.history.endComposition();
    onEssayChange();
  });
  essay.addEventListener("input", event => {
    if (event.isComposing) return;
    onEssayChange();
  });
  $("finishKeyboard").addEventListener("click", () => startFinal("keyboard"));

  /* Paper: camera only, no microphone, only the chosen area */

  const preview = $("preview");
  let stream = null;
  let capture = null;
  let crop = null;
  let drag = null;
  let statusTimer = null;

  function videoScale() {
    const rect = preview.getBoundingClientRect();
    return { rect, sx: preview.videoWidth / rect.width, sy: preview.videoHeight / rect.height };
  }

  function drawCropBox() {
    if (!crop || !preview.videoWidth) return;
    const { sx, sy } = videoScale();
    const box = $("cropBox");
    box.style.left = crop.x / sx + "px";
    box.style.top = crop.y / sy + "px";
    box.style.width = crop.width / sx + "px";
    box.style.height = crop.height / sy + "px";
  }

  function syncStartButton() {
    $("recordStart").disabled = !($("cropCheck").checked && crop && crop.width >= 40 && crop.height >= 40);
  }

  function pointToVideo(event) {
    const { rect, sx, sy } = videoScale();
    return {
      x: Math.min(Math.max(event.clientX - rect.left, 0), rect.width) * sx,
      y: Math.min(Math.max(event.clientY - rect.top, 0), rect.height) * sy
    };
  }

  $("framer").addEventListener("pointerdown", event => {
    if (!preview.videoWidth) return;
    drag = pointToVideo(event);
    $("framer").setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  $("framer").addEventListener("pointermove", event => {
    if (!drag) return;
    const point = pointToVideo(event);
    crop = {
      x: Math.round(Math.min(drag.x, point.x)),
      y: Math.round(Math.min(drag.y, point.y)),
      width: Math.round(Math.abs(point.x - drag.x)),
      height: Math.round(Math.abs(point.y - drag.y))
    };
    $("cropCheck").checked = false;
    drawCropBox();
    syncStartButton();
  });
  $("framer").addEventListener("pointerup", () => { drag = null; });
  $("framer").addEventListener("pointercancel", () => { drag = null; });
  $("cropCheck").addEventListener("change", syncStartButton);
  window.addEventListener("resize", drawCropBox);

  $("cameraOn").addEventListener("click", async () => {
    const devices = navigator.mediaDevices;
    if (!devices || typeof devices.getUserMedia !== "function") {
      $("paperStatus").textContent = "";
      alert("이 브라우저에서는 카메라를 쓸 수 없어요. 키보드로 쓰기나 기기 없이 쓰기를 이용해 주세요.");
      return;
    }
    try {
      stream = await devices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
    } catch (error) {
      alert("카메라를 켜지 못했어요. 카메라 권한을 확인해 주세요.");
      return;
    }
    stream.getAudioTracks().forEach(track => { track.stop(); stream.removeTrack(track); });
    preview.srcObject = stream;
    try { await preview.play(); } catch (error) { /* autoplay is allowed for muted video */ }
    if (!preview.videoWidth) await new Promise(resolve => preview.addEventListener("loadedmetadata", resolve, { once: true }));
    crop = {
      x: Math.round(preview.videoWidth * 0.1),
      y: Math.round(preview.videoHeight * 0.15),
      width: Math.round(preview.videoWidth * 0.8),
      height: Math.round(preview.videoHeight * 0.7)
    };
    $("framer").hidden = false;
    $("framer").classList.remove("offscreen");
    $("cameraOn").hidden = true;
    $("cropCheckLabel").hidden = false;
    $("recordStart").hidden = false;
    $("cropCheck").checked = false;
    requestAnimationFrame(drawCropBox);
    syncStartButton();
  });

  function updatePaperStatus() {
    const count = state.segments.size;
    $("paperStatus").textContent = "글이 바뀐 구간 " + count + "개를 이 기기에 보관 중이에요. 각 구간은 10분이 지나면 지워져요."
      + (aiOn() ? "" : " AI 분석이 꺼져 있어 힌트는 뜨지 않아요.");
  }

  $("recordStart").addEventListener("click", () => {
    if ($("recordStart").disabled) return;
    const view = $("paperView");
    capture = Paper.createCapture({
      source: preview,
      getCrop: () => crop,
      store: state.segments,
      onSegment: segment => {
        updatePaperStatus();
        if (aiOn()) hintQueue.push({ assignment: assignment(), text: "", segmentId: segment.id });
      },
      onFrame: work => {
        if (view.width !== work.width) view.width = work.width;
        if (view.height !== work.height) view.height = work.height;
        view.getContext("2d").drawImage(work, 0, 0);
      }
    });
    capture.start();
    $("framer").classList.add("offscreen");
    $("paperSetup").hidden = true;
    $("paperLive").hidden = false;
    updatePaperStatus();
    statusTimer = setInterval(updatePaperStatus, 5000);
  });

  function stopCamera() {
    if (capture) capture.stop();
    capture = null;
    clearInterval(statusTimer);
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    preview.srcObject = null;
    $("framer").hidden = true;
    $("framer").classList.remove("offscreen");
    $("paperSetup").hidden = false;
    $("paperLive").hidden = true;
    $("cameraOn").hidden = false;
    $("cropCheckLabel").hidden = true;
    $("recordStart").hidden = true;
    $("cropCheck").checked = false;
  }

  $("cameraOff").addEventListener("click", stopCamera);
  $("finishPaper").addEventListener("click", () => startFinal("paper"));
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopCamera(); });
  setInterval(() => state.segments.purge(), 15000);

  /* Whole-text feedback after the end signal */

  const finalQueue = Core.createLatestQueue(
    job => {
      const engine = analyzer();
      if (job.segmentId && engine.kind !== "openai") return Promise.reject(new Error("종이 글을 살펴보려면 교사 설정에서 API 키를 적용해야 해요."));
      return engine.final(job).then(result => Object.assign({ local: engine.kind !== "openai" }, result));
    },
    showFinal,
    error => { $("finalStatus").textContent = "글 전체를 살펴보지 못했어요: " + error.message; }
  );

  function startFinal(source) {
    $("final").hidden = false;
    $("readingBlock").hidden = true;
    $("feedback").replaceChildren();
    let job;
    if (source === "paper") {
      if (!capture) { $("finalStatus").textContent = "촬영 중일 때만 종이 글을 살펴볼 수 있어요."; return; }
      if (!aiOn()) { $("finalStatus").textContent = "종이 글을 살펴보려면 교사 설정에서 API 키를 적용해야 해요."; return; }
      const segment = capture.finalSegment();
      job = { assignment: assignment(), text: "", segmentId: segment.id };
    } else {
      const text = essay.value.replace(END_MARK, "").trim();
      if (!text) { $("finalStatus").textContent = "아직 쓴 글이 없어요."; return; }
      job = { assignment: assignment(), text };
    }
    $("finalStatus").textContent = "글 전체를 살펴보고 있어요. 그동안 계속 써도 돼요.";
    finalQueue.push(job);
  }

  function showFinal(result, job) {
    const reading = job.segmentId ? result.reading : job.text;
    state.feedback.setPending({ reading, underlined: result.underlined || "", circledCell: result.circledCell || "" });
    $("reading").value = reading;
    const holds = (reading.match(/\[판독 보류\]/gu) || []).length;
    $("holdNote").textContent = !reading
      ? "글을 읽어 내지 못했어요. 직접 쓰거나 버려 주세요."
      : holds ? "[판독 보류] " + holds + "곳: 확실하지 않아 비워 둔 곳이에요. 직접 고쳐 주세요." : "";
    $("readingBlock").hidden = false;
    $("finalStatus").textContent = (result.local ? "예시 힌트예요(AI 분석 아님). " : "")
      + "맞지 않는 내용은 고치거나 버려 주세요. 확인한 글만 기록에 남아요.";
    const list = $("feedback");
    list.replaceChildren();
    result.feedback.forEach(item => {
      const card = element("li", "card");
      const head = element("div", "hint-head");
      head.append(element("span", "aspect", item.aspect));
      const close = element("button", "link", "이 힌트 버리기");
      close.type = "button";
      close.addEventListener("click", () => card.remove());
      head.append(close);
      card.append(head);
      if (item.observation) card.append(element("p", "observation", item.observation));
      card.append(element("p", "", item.message));
      if (item.keywords.length) card.append(chips(item.keywords));
      list.append(card);
    });
  }

  $("confirm").addEventListener("click", () => {
    const pending = state.feedback.pending;
    try {
      const record = state.feedback.confirm($("reading").value);
      state.pairPrefill = pending;
      $("readingBlock").hidden = true;
      $("finalStatus").textContent = "확인했어요. 확인한 글이 교사 기록에 남았어요.";
      renderRecords();
      openPair(record.text);
    } catch (error) {
      $("holdNote").textContent = error.message;
    }
  });

  $("discard").addEventListener("click", () => {
    state.feedback.discard();
    $("reading").value = "";
    $("readingBlock").hidden = true;
    $("feedback").replaceChildren();
    $("finalStatus").textContent = "버렸어요. 아무것도 기록하지 않았어요.";
  });

  /* Claim sentence and table cell, then exactly one question */

  function cellsOf(table) {
    const rows = Core.parseTable(table);
    const cells = [];
    for (let r = 1; r < rows.length; r++) {
      for (let c = 1; c < rows[r].length; c++) {
        if (!rows[r][c]) continue;
        cells.push({ value: rows[r][c], label: rows[r][0] + " · " + ((rows[0] || [])[c] || "") + " · " + rows[r][c] });
      }
    }
    return cells;
  }

  function choose(list, button) {
    list.querySelectorAll("button").forEach(other => other.setAttribute("aria-pressed", String(other === button)));
  }

  function syncPair() {
    $("pickedClaim").textContent = state.claim || "고르지 않았어요.";
    $("pickedCell").textContent = state.cell ? state.cell.label : "고르지 않았어요.";
    $("askQuestion").disabled = !(state.claim && state.cell) || state.asking || !$("questionBox").hidden;
  }

  function openPair(text) {
    state.claim = null;
    state.cell = null;
    const prefill = state.pairPrefill || {};
    const usable = value => value && !value.includes(Core.HOLD) ? value : "";
    const underlined = usable(prefill.underlined);
    const circled = usable(prefill.circledCell);

    const claims = $("claimList");
    claims.replaceChildren();
    Core.sentences(text).forEach(sentence => {
      const item = element("li");
      const button = element("button", "pick", sentence);
      button.type = "button";
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => { state.claim = sentence; choose(claims, button); syncPair(); });
      item.append(button);
      claims.append(item);
      if (!state.claim && underlined && (sentence.includes(underlined) || underlined.includes(sentence))) {
        state.claim = sentence;
        button.setAttribute("aria-pressed", "true");
      }
    });

    const grid = $("cellGrid");
    grid.replaceChildren();
    cellsOf(assignment().table).forEach(cell => {
      const button = element("button", "pick", cell.label);
      button.type = "button";
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => { state.cell = cell; choose(grid, button); syncPair(); });
      grid.append(button);
      if (!state.cell && circled && (cell.value === circled || cell.label.includes(circled))) {
        state.cell = cell;
        button.setAttribute("aria-pressed", "true");
      }
    });

    $("questionBox").hidden = true;
    $("questionStatus").textContent = underlined || circled ? "종이에서 밑줄과 동그라미로 보인 곳을 미리 골라 두었어요. 다르면 바꿔 주세요." : "";
    $("pair").hidden = false;
    syncPair();
  }

  $("askQuestion").addEventListener("click", () => {
    if (state.asking || !state.claim || !state.cell || !$("questionBox").hidden) return;
    state.asking = true;
    syncPair();
    $("questionStatus").textContent = "질문을 만들고 있어요. 그동안 계속 써도 돼요.";
    const claim = state.claim;
    const cell = state.cell.label;
    Promise.resolve().then(() => analyzer().question(claim, cell)).then(question => {
      $("question").textContent = question;
      $("questionBox").hidden = false;
      $("questionStatus").textContent = "답은 스스로 찾아봐요. 다른 질문은 이 질문을 닫은 뒤에 받을 수 있어요.";
    }).catch(error => {
      $("questionStatus").textContent = "질문을 받지 못했어요: " + error.message;
    }).finally(() => {
      state.asking = false;
      syncPair();
    });
  });

  $("closeQuestion").addEventListener("click", () => {
    $("questionBox").hidden = true;
    $("question").textContent = "";
    $("questionStatus").textContent = "";
    syncPair();
  });

  /* Teacher record: confirmed text only */

  function renderRecords() {
    const query = $("search").value.trim();
    const records = query ? state.feedback.search(query) : state.feedback.records;
    const list = $("records");
    list.replaceChildren();
    if (!records.length) {
      list.append(element("li", "note", query ? "찾는 문장이 없어요." : "아직 확인한 글이 없어요."));
      return;
    }
    records.slice().reverse().forEach(record => {
      const item = element("li", "record");
      item.append(element("time", "", new Date(record.confirmedAt).toLocaleTimeString("ko-KR")));
      item.append(element("p", "", record.text));
      list.append(item);
    });
  }
  $("search").addEventListener("input", renderRecords);

  $("topic").value = DEFAULT_TOPIC;
  $("table").value = DEFAULT_TABLE;
  selectTab("keyboard");
  updateEngine();
  syncHintsEmpty();
  renderRecords();

  window.CoachApp = {
    history: state.history,
    segments: state.segments,
    feedback: state.feedback,
    get capture() { return capture; },
    get hintBusy() { return hintQueue.busy; }
  };
})();
