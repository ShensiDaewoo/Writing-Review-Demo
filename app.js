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
  const IDLE_MS = 20000;

  const state = {
    apiKey: "",
    openai: null,
    segments: Core.createSegmentStore(),
    feedback: Core.createFeedbackStore(),
    history: Core.createHistory(),
    lastSentences: "",
    lastText: "",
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
      ? "AI 분석 켜짐(" + Core.MODEL + "). 쓰는 중 바뀐 문장, 종이의 변화 구간, 말로 하기 녹음이 OpenAI로 전송돼요."
      : "AI 분석 꺼짐. 키보드 글에는 기기 안에서 만든 예시 힌트(AI 분석 아님)를 보여 줘요. 종이 글은 분석하지 않고, 말로 하기는 쓸 수 없어요.";
    $("engine").classList.toggle("on", aiOn());
    syncTalk();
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

  const tabs = ["keyboard", "paper", "speech", "nodevice"];
  function selectTab(name) {
    tabs.forEach(tab => {
      const selected = tab === name;
      $("tab-" + tab).setAttribute("aria-selected", String(selected));
      $(tab).hidden = !selected;
    });
    if (name !== "paper") stopCamera();
    if (name !== "speech") cancelTalk();
    resetIdle();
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
    if (text !== state.lastText) {
      state.lastText = text;
      noteActivity("keyboard", true);
    }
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
    noteActivity("keyboard", false);
    if (event.isComposing) return;
    onEssayChange();
  });
  $("finishKeyboard").addEventListener("click", () => startFinal("keyboard"));

  /* Paper: camera only, no microphone */

  const preview = $("preview");
  let stream = null;
  let capture = null;
  let statusTimer = null;

  function updatePaperStatus() {
    const count = state.segments.size;
    $("paperStatus").textContent = "글이 바뀐 구간 " + count + "개를 이 기기에 보관 중이에요. 각 구간은 10분이 지나면 지워져요."
      + (aiOn() ? "" : " AI 분석이 꺼져 있어 힌트는 뜨지 않아요.");
  }

  function startCapture(rotate) {
    capture = Paper.createCapture({
      source: preview,
      getCrop: () => ({ x: 0, y: 0, width: preview.videoWidth, height: preview.videoHeight }),
      store: state.segments,
      rotate,
      // Any hand movement counts, so the review banner can appear even when
      // the change was too small to keep as a segment.
      onActivity: () => noteActivity("paper", true),
      onSegment: segment => {
        updatePaperStatus();
        if (aiOn()) hintQueue.push({ assignment: assignment(), text: "", segmentId: segment.id });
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
    if (idle.source === "paper") resetIdle();
  }

  $("cameraOff").addEventListener("click", stopCamera);
  $("finishPaper").addEventListener("click", () => startFinal("paper"));

  /* Speech: the microphone is on only while the button is held; audio is dropped after transcription */

  const Speech = window.SpeechCoach;
  const SHORT_TAKE = "너무 짧아서 보내지 않았어요. 버튼을 누른 채로 말해 주세요.";
  const speech = { learned: [], spoken: [], held: 0, sequence: 0 };
  const talkButton = $("talk");
  let talking = false;
  let talkTimer = null;
  const recorder = Speech.createRecorder({
    getDevices: () => navigator.mediaDevices,
    getRecorderClass: () => window.MediaRecorder,
    onAutoStop: () => endTalk()
  });

  function dialectOn() { return $("dialectHelp").checked; }
  function spokenText() { return speech.spoken.join(" "); }

  function syncTalk() {
    talkButton.disabled = !aiOn();
    $("talkLock").hidden = aiOn();
    if (!aiOn()) cancelTalk();
  }

  function setTalking(on) {
    talkButton.classList.toggle("recording", on);
    talkButton.textContent = on ? "듣고 있어요. 손을 떼면 끝나요" : "누르고 말하기";
    clearInterval(talkTimer);
    if (on) {
      talkTimer = setInterval(() => {
        if (recorder.elapsed) $("talkStatus").textContent = "녹음 중 " + Math.floor(recorder.elapsed / 1000) + "초 / 60초";
      }, 250);
    }
  }

  async function beginTalk() {
    if (!aiOn() || talking) return;
    talking = true;
    noteActivity("speech", false);
    setTalking(true);
    $("talkStatus").textContent = "마이크를 켜고 있어요.";
    try {
      await recorder.start();
    } catch (error) {
      talking = false;
      setTalking(false);
      $("talkStatus").textContent = error && error.name === "NotAllowedError"
        ? "마이크 권한이 없어요. 기기 설정에서 권한을 확인해 주세요."
        : (error && error.message) || "마이크를 켜지 못했어요.";
    }
  }

  async function endTalk() {
    if (!talking) return;
    talking = false;
    setTalking(false);
    const take = await recorder.stop();
    if (!take) {
      $("talkStatus").textContent = SHORT_TAKE;
      return;
    }
    $("talkStatus").textContent = "";
    sendTake(take.blob);
  }

  function cancelTalk() {
    if (!talking && !recorder.recording) return;
    talking = false;
    recorder.cancel();
    setTalking(false);
    $("talkStatus").textContent = "녹음을 멈추고 지웠어요.";
  }

  function sendTake(blob) {
    const card = element("li", "card utterance");
    const head = element("div", "hint-head");
    head.append(element("span", "aspect", "받아쓰기 " + (++speech.sequence)));
    const status = element("p", "note", "받아쓰는 중이에요. 그동안 계속 말해도 돼요.");
    card.append(head, status);
    $("utterances").append(card);
    speech.held++;
    Speech.transcribe({ apiKey: state.apiKey, blob, assignment: assignment(), learned: speech.learned, dialect: dialectOn() })
      .then(result => fillCard(card, status, Core.normalizeReading(result.text)))
      .catch(error => failCard(card, status, "받아쓰지 못했어요: " + error.message + " 녹음은 지웠어요. 다시 말해 주세요."))
      .finally(() => { speech.held--; });
  }

  function discardButton(card) {
    const button = element("button", "secondary", "버리기");
    button.type = "button";
    button.addEventListener("click", () => card.remove());
    return button;
  }

  function failCard(card, status, message) {
    status.textContent = message;
    const row = element("div", "row");
    row.append(discardButton(card));
    card.append(row);
  }

  function fillCard(card, status, original) {
    if (!original) {
      failCard(card, status, "알아듣지 못했어요. 녹음은 지웠어요. 다시 말해 주세요.");
      return;
    }
    status.textContent = "받아쓴 말이에요. 틀린 곳은 고치고, 맞으면 확인해 주세요.";
    const area = element("textarea", "");
    area.rows = 3;
    area.lang = "ko";
    area.value = original;
    area.setAttribute("aria-label", "받아쓴 말");
    const glossLine = element("div", "gloss");
    const note = element("p", "note");
    const sync = () => {
      const found = Speech.gloss(area.value);
      glossLine.replaceChildren();
      if (found.length) {
        glossLine.append(element("span", "label", "사투리 풀이(참고)"));
        glossLine.append(chips(found.map(item => item.dialect + " → " + item.standard)));
      }
      const holds = (area.value.match(/\[판독 보류\]/gu) || []).length;
      note.textContent = holds ? "[판독 보류] " + holds + "곳: 확실하지 않아 비워 둔 곳이에요. 직접 고쳐 주세요." : "";
    };
    area.addEventListener("input", sync);
    sync();
    const confirm = element("button", "", "확인했어요");
    confirm.type = "button";
    confirm.addEventListener("click", () => {
      const edited = area.value.trim();
      if (!edited) {
        note.textContent = "확인할 말이 비어 있어요. 필요 없으면 버리기를 눌러요.";
        return;
      }
      if (dialectOn()) speech.learned = Speech.mergeLearned(speech.learned, Speech.learnWords(original, edited));
      card.remove();
      addSpoken(edited);
    });
    const row = element("div", "row");
    row.append(confirm, discardButton(card));
    card.append(area, glossLine, note, row);
  }

  function addSpoken(text) {
    const ended = Speech.END_MARK.test(text);
    const clean = text.replace(Speech.END_MARK, "").trim();
    if (clean) speech.spoken.push(clean);
    renderSpoken();
    if (ended) {
      startFinal("speech");
      return;
    }
    noteActivity("speech", true);
    if (clean && aiOn()) {
      const all = spokenText();
      hintQueue.push({ assignment: assignment(), text: all, spoken: { glossary: Speech.gloss(all) } });
    }
  }

  function renderSpoken() {
    const list = $("spokenList");
    list.replaceChildren();
    speech.spoken.forEach((text, index) => {
      const item = element("li", "");
      item.append(element("span", "", text));
      const remove = element("button", "link", "지우기");
      remove.type = "button";
      remove.addEventListener("click", () => { speech.spoken.splice(index, 1); renderSpoken(); });
      item.append(remove);
      list.append(item);
    });
    $("spokenEmpty").hidden = speech.spoken.length > 0;
  }

  talkButton.addEventListener("pointerdown", event => {
    if (event.button) return;
    event.preventDefault();
    try { talkButton.setPointerCapture(event.pointerId); } catch (error) { /* not every pointer can be captured */ }
    beginTalk();
  });
  ["pointerup", "pointercancel", "lostpointercapture"].forEach(type => talkButton.addEventListener(type, () => endTalk()));
  talkButton.addEventListener("contextmenu", event => event.preventDefault());
  talkButton.addEventListener("keydown", event => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) beginTalk();
  });
  talkButton.addEventListener("keyup", event => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    endTalk();
  });
  talkButton.addEventListener("blur", () => endTalk());
  $("finishSpeech").addEventListener("click", () => startFinal("speech"));

  /* Pause banner: after writing stops without an end signal, offer a whole-text review */

  const idle = { source: null, dirty: false, timer: null };

  function hideBanner() { $("reviewBanner").hidden = true; }

  function resetIdle() {
    clearTimeout(idle.timer);
    idle.dirty = false;
    hideBanner();
  }

  function noteActivity(source, wrote) {
    hideBanner();
    if (wrote) {
      idle.dirty = true;
      idle.source = source;
    }
    clearTimeout(idle.timer);
    if (idle.dirty) idle.timer = setTimeout(showBanner, IDLE_MS);
  }

  function showBanner() {
    if (!idle.dirty) return;
    if (idle.source === "paper" && !capture) return;
    $("reviewBanner").hidden = false;
  }

  $("reviewYes").addEventListener("click", () => startFinal(idle.source || "keyboard"));
  $("reviewNo").addEventListener("click", resetIdle);
  document.addEventListener("visibilitychange", () => { if (document.hidden) { stopCamera(); cancelTalk(); } });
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
    resetIdle();
    $("final").hidden = false;
    $("readingBlock").hidden = true;
    $("feedback").replaceChildren();
    let job;
    if (source === "paper") {
      if (!capture) { $("finalStatus").textContent = "촬영 중일 때만 종이 글을 살펴볼 수 있어요."; return; }
      if (!aiOn()) { $("finalStatus").textContent = "종이 글을 살펴보려면 교사 설정에서 API 키를 적용해야 해요."; return; }
      const segment = capture.finalSegment();
      job = { assignment: assignment(), text: "", segmentId: segment.id };
    } else if (source === "speech") {
      const text = spokenText();
      if (!text) { $("finalStatus").textContent = "아직 확인한 말이 없어요."; return; }
      job = { assignment: assignment(), text, spoken: { glossary: Speech.gloss(text) } };
    } else {
      const text = essay.value.replace(END_MARK, "").trim();
      if (!text) { $("finalStatus").textContent = "아직 쓴 글이 없어요."; return; }
      job = { assignment: assignment(), text };
    }
    $("finalStatus").textContent = source === "speech"
      ? "확인한 말 전체를 살펴보고 있어요. 확인하지 않은 받아쓰기는 빼고 살펴봐요. 그동안 계속 말해도 돼요."
      : "글 전체를 살펴보고 있어요. 그동안 계속 써도 돼요.";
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
    get hintBusy() { return hintQueue.busy; },
    pause() { stopCamera(); cancelTalk(); },
    speech: {
      get heldAudio() { return speech.held; },
      get learned() { return speech.learned.slice(); },
      get spoken() { return speech.spoken.slice(); },
      get recording() { return recorder.recording; }
    }
  };
})();
