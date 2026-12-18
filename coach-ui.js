(function (root) {
  "use strict";

  const Core = root.CoachCore;
  const DEFAULT_TOPIC = "등하굣길을 더 안전하게 만들자";
  const DEFAULT_TABLE = "구분,지난해,현재\n정문 앞,14건,9건\n후문 삼거리,10건,6건\n체육관 옆길,7건,5건\n합계,31건,20건";
  const MAX_HINTS = 6;
  const IDLE_MS = 20000;
  // Demo screen lock requested for the classroom demo. Anyone who reads this file can see it,
  // so it only keeps students from opening teacher settings by accident; it is not real security.
  const TEACHER_ID = "1234";
  const TEACHER_PASSWORD = "1234";

  // Screen parts shared by the writing app and the speaking app: teacher settings and API key,
  // hints, whole feedback, the claim and table cell question, the teacher record and the pause banner.
  // config.noun is "글" or "말"; config.keepGoing is "계속 써도 돼요" or "계속 말해도 돼요".
  function create(config) {
    const $ = id => document.getElementById(id);
    const noun = config.noun;
    const keepGoing = config.keepGoing;
    const state = {
      apiKey: "",
      openai: null,
      feedback: Core.createFeedbackStore(),
      pairPrefill: null,
      claim: null,
      cell: null,
      asking: false
    };
    const idle = { source: null, dirty: false, timer: null };

    function assignment() {
      return { topic: $("topic").value.trim(), table: $("table").value.trim() };
    }

    function aiOn() { return Boolean(state.apiKey); }

    function analyzer() {
      if (state.apiKey) {
        if (!state.openai) {
          state.openai = Core.createOpenAIAnalyzer({ apiKey: state.apiKey, segments: config.segments || null, renderFrame: config.renderFrame || null });
        }
        return state.openai;
      }
      return Core.createLocalAnalyzer();
    }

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

    /* Teacher mode: teacher settings and the teacher record are shown only here */

    let teacher = false;

    function clearLogin() {
      $("teacherId").value = "";
      $("teacherPassword").value = "";
      $("teacherError").textContent = "";
    }

    function setTeacher(on) {
      teacher = on;
      $("settings").hidden = !on;
      $("settings").open = on;
      $("record").hidden = !on;
      $("teacherBanner").hidden = !on;
      $("teacherOpen").hidden = on;
      $("teacherLogin").hidden = true;
      clearLogin();
      if (!on) {
        $("search").value = "";
        renderRecords();
      }
      if (config.onTeacherChange) config.onTeacherChange(on);
    }

    function signIn() {
      if ($("teacherId").value.trim() === TEACHER_ID && $("teacherPassword").value === TEACHER_PASSWORD) {
        setTeacher(true);
        return;
      }
      $("teacherPassword").value = "";
      $("teacherError").textContent = "아이디나 비밀번호가 맞지 않아요.";
    }

    $("teacherOpen").addEventListener("click", () => {
      clearLogin();
      $("teacherLogin").hidden = false;
      $("teacherId").focus();
    });
    $("teacherCancel").addEventListener("click", () => {
      clearLogin();
      $("teacherLogin").hidden = true;
    });
    $("teacherSignIn").addEventListener("click", signIn);
    $("teacherPassword").addEventListener("keydown", event => { if (event.key === "Enter") signIn(); });
    $("teacherExit").addEventListener("click", () => setTeacher(false));

    /* Engine status and API key (teacher mode only) */

    function updateEngine() {
      $("engine").textContent = config.engineText(aiOn());
      $("engine").classList.toggle("on", aiOn());
      if (config.onEngineChange) config.onEngineChange(aiOn());
    }

    $("applyKey").addEventListener("click", () => {
      if (!teacher) return;
      state.apiKey = $("apiKey").value.trim();
      $("apiKey").value = "";
      state.openai = null;
      updateEngine();
    });
    $("clearKey").addEventListener("click", () => {
      if (!teacher) return;
      state.apiKey = "";
      state.openai = null;
      $("apiKey").value = "";
      updateEngine();
    });

    /* Hints: never block, newest wins */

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
        if (config.onHintResult) config.onHintResult(result, job);
      },
      error => { $("hintsEmpty").hidden = false; $("hintsEmpty").textContent = "힌트를 받지 못했어요: " + error.message; }
    );

    /* Pause banner: after the student stops without an end signal, offer a whole review */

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
      if (config.canShowBanner && !config.canShowBanner(idle.source)) return;
      $("reviewBanner").hidden = false;
    }

    $("reviewYes").addEventListener("click", () => startFinal(idle.source || config.defaultSource));
    $("reviewNo").addEventListener("click", resetIdle);

    /* Whole feedback after the end signal */

    const finalQueue = Core.createLatestQueue(
      job => {
        const engine = analyzer();
        if (job.segmentId && engine.kind !== "openai") return Promise.reject(new Error("종이 글을 살펴보려면 선생님이 교사 모드에서 API 키를 적용해야 해요."));
        return engine.final(job).then(result => Object.assign({ local: engine.kind !== "openai" }, result));
      },
      showFinal,
      error => { $("finalStatus").textContent = noun + " 전체를 살펴보지 못했어요: " + error.message; }
    );

    // config.buildFinal(source) returns { job, status } to start, or { error } to explain why not.
    function startFinal(source) {
      resetIdle();
      $("final").hidden = false;
      $("readingBlock").hidden = true;
      $("feedback").replaceChildren();
      const built = config.buildFinal(source);
      if (!built || built.error) {
        $("finalStatus").textContent = built ? built.error : "";
        return;
      }
      $("finalStatus").textContent = built.status || noun + " 전체를 살펴보고 있어요. 그동안 " + keepGoing + ".";
      finalQueue.push(built.job);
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
        + "맞지 않는 내용은 고치거나 버려 주세요. 확인한 " + noun + "만 기록에 남아요.";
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
      if (config.onFinalShown) config.onFinalShown(result, job);
    }

    $("confirm").addEventListener("click", () => {
      const pending = state.feedback.pending;
      try {
        const record = state.feedback.confirm($("reading").value);
        state.pairPrefill = pending;
        $("readingBlock").hidden = true;
        $("finalStatus").textContent = "확인했어요. 확인한 " + noun + "이 교사 기록에 남았어요.";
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
      $("questionStatus").textContent = "질문을 만들고 있어요. 그동안 " + keepGoing + ".";
      const claim = state.claim;
      const cell = state.cell.label;
      Promise.resolve().then(() => analyzer().question(claim, cell)).then(question => {
        $("question").textContent = question;
        $("questionBox").hidden = false;
        $("questionStatus").textContent = "답은 스스로 찾아봐요. 다른 질문은 이 질문을 닫은 뒤에 받을 수 있어요.";
        if (config.onQuestion) config.onQuestion(question);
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
        list.append(element("li", "note", query ? "찾는 문장이 없어요." : "아직 확인한 " + noun + "이 없어요."));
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

    function init() {
      $("topic").value = DEFAULT_TOPIC;
      $("table").value = DEFAULT_TABLE;
      setTeacher(false);
      updateEngine();
      syncHintsEmpty();
      renderRecords();
    }

    return {
      $, element, chips, state, idle,
      assignment, aiOn, analyzer, hintQueue,
      startFinal, noteActivity, resetIdle, init,
      get teacher() { return teacher; }
    };
  }

  root.CoachUI = { create };
})(window);
