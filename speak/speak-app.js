(function () {
  "use strict";

  // Speaking app: push-to-talk only. No camera anywhere. The microphone is on only while the
  // button is held, and the audio is dropped once its transcription request ends.
  const Core = window.CoachCore;
  const Speech = window.SpeechCoach;
  const SHORT_TAKE = "너무 짧아서 보내지 않았어요. 버튼을 누른 채로 말해 주세요.";
  const speech = { learned: [], spoken: [], held: 0, sequence: 0 };

  const ui = window.CoachUI.create({
    noun: "말",
    keepGoing: "계속 말해도 돼요",
    defaultSource: "speech",
    engineText: on => on
      ? "AI 분석 켜짐(" + Core.MODEL + "). 말하기 녹음은 받아쓰기를 위해, 확인한 말은 힌트를 위해 OpenAI로 전송돼요."
      : "AI 분석 꺼짐. 선생님이 교사 모드에서 API 키를 적용해야 말하기를 쓸 수 있어요.",
    onEngineChange: on => {
      syncTalk();
      if (!on) stopVoice();
    },
    onTeacherChange: on => { if (!on && ui.aiOn()) say(GREETING, "wave"); },
    onHintResult: result => { if (result.hints.length) say(result.hints[0].message, "nod"); },
    onQuestion: question => say(question, "nod"),
    onFinalShown: () => say("말한 내용 전체를 살펴봤어요. 아래 카드를 하나씩 읽어 보세요.", "nod"),
    buildFinal: () => {
      const text = spokenText();
      if (!text) return { error: "아직 확인한 말이 없어요." };
      return {
        job: { assignment: ui.assignment(), text, spoken: { glossary: Speech.gloss(text) } },
        status: "확인한 말 전체를 살펴보고 있어요. 확인하지 않은 받아쓰기는 빼고 살펴봐요. 그동안 계속 말해도 돼요."
      };
    }
  });
  const $ = ui.$;
  const element = ui.element;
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
    talkButton.disabled = !ui.aiOn();
    $("talkLock").hidden = ui.aiOn();
    if (!ui.aiOn()) cancelTalk();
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
    if (!ui.aiOn() || talking) return;
    talking = true;
    stopVoice();
    ui.noteActivity("speech", false);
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
    Speech.transcribe({ apiKey: ui.state.apiKey, blob, assignment: ui.assignment(), learned: speech.learned, dialect: dialectOn() })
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
        glossLine.append(ui.chips(found.map(item => item.dialect + " → " + item.standard)));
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
      ui.startFinal("speech");
      return;
    }
    ui.noteActivity("speech", true);
    if (clean && ui.aiOn()) {
      const all = spokenText();
      ui.hintQueue.push({ assignment: ui.assignment(), text: all, spoken: { glossary: Speech.gloss(all) } });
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
  $("finishSpeech").addEventListener("click", () => ui.startFinal("speech"));
  document.addEventListener("visibilitychange", () => { if (document.hidden) { cancelTalk(); stopVoice(); } });

  /* Coach avatar and Busan-accent voice. The voice never plays while the microphone is on. */

  const GREETING = "안녕하세요. 저는 말하기 코치예요. 버튼을 누르고 있는 동안 제안을 말해 보세요.";
  const NOD_END_MS = 3100;
  const avatar = $("avatar");
  const voice = { seq: 0, audio: null, url: "", line: GREETING };
  let nodTimer = null;

  // Load the silent clip into memory so it can replay inside the Android app as well.
  fetch("avatar.mp4")
    .then(response => response.ok ? response.blob() : Promise.reject(new Error(String(response.status))))
    .then(blob => { avatar.src = URL.createObjectURL(blob); })
    .catch(() => { avatar.src = "avatar.mp4"; });

  // "nod" plays the nod and smile and holds the smile; "wave" plays to the end, which waves.
  function animate(motion) {
    if (!avatar.getAttribute("src")) return;
    clearTimeout(nodTimer);
    try {
      avatar.currentTime = 0;
      const playing = avatar.play();
      if (playing && typeof playing.catch === "function") playing.catch(() => {});
      if (motion === "nod") nodTimer = setTimeout(() => avatar.pause(), NOD_END_MS);
    } catch (error) { /* the coach line still shows without the clip */ }
  }

  function stopVoice() {
    voice.seq++;
    if (voice.audio) {
      voice.audio.pause();
      voice.audio = null;
    }
    if (voice.url) {
      URL.revokeObjectURL(voice.url);
      voice.url = "";
    }
    $("coach").classList.remove("speaking");
  }

  async function speakLine(text) {
    stopVoice();
    if (!$("voiceOn").checked || !ui.aiOn() || talking || recorder.recording) return;
    const id = voice.seq;
    $("voiceStatus").textContent = "";
    try {
      const blob = await Speech.synthesize({ apiKey: ui.state.apiKey, text });
      if (id !== voice.seq || talking || recorder.recording || !$("voiceOn").checked) return;
      voice.url = URL.createObjectURL(blob);
      const audio = new Audio(voice.url);
      voice.audio = audio;
      $("coach").classList.add("speaking");
      audio.addEventListener("ended", () => { if (voice.audio === audio) stopVoice(); });
      await audio.play();
    } catch (error) {
      if (id === voice.seq) {
        $("coach").classList.remove("speaking");
        $("voiceStatus").textContent = "코치 목소리를 듣지 못했어요: " + error.message + " 화면의 글로 확인해 주세요.";
      }
    }
  }

  function say(text, motion) {
    voice.line = text;
    $("coachLine").textContent = text;
    animate(motion);
    speakLine(text);
  }

  $("voiceAgain").addEventListener("click", () => {
    animate("nod");
    speakLine(voice.line);
  });
  $("voiceOn").addEventListener("change", () => { if (!$("voiceOn").checked) stopVoice(); });

  ui.init();

  window.CoachApp = {
    feedback: ui.state.feedback,
    get hintBusy() { return ui.hintQueue.busy; },
    pause() { cancelTalk(); stopVoice(); },
    get voiceLine() { return voice.line; },
    speech: {
      get heldAudio() { return speech.held; },
      get learned() { return speech.learned.slice(); },
      get spoken() { return speech.spoken.slice(); },
      get recording() { return recorder.recording; }
    }
  };
})();
