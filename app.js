(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const editor = $("writing");
  const history = ReviewCore.createHistory();
  const review = ReviewCore.createReviewState(revision =>
    new Promise((resolve, reject) => setTimeout(() => {
      try { resolve(ReviewCore.compare(revision.before, revision.after)); }
      catch (error) { reject(error); }
    }, 0)));
  let commitTimer;
  let reviewSerial = 0;
  let claim = "";
  let chosenCell = null;
  let busy = false;

  function showRevisions() {
    const revisions = history.revisions;
    const select = $("revision");
    const selected = select.value;
    select.replaceChildren();
    if (!revisions.length) {
      select.add(new Option("변경 이력이 없어요", ""));
      $("history-status").textContent = "변경 이력이 아직 없어요.";
      return;
    }
    revisions.forEach((revision, index) => select.add(new Option("변경 " + (index + 1), String(index))));
    select.value = selected && Number(selected) < revisions.length ? selected : String(revisions.length - 1);
    $("history-status").textContent = "변경 " + revisions.length + "개를 살펴볼 수 있어요.";
  }
  function commit() {
    clearTimeout(commitTimer);
    if (history.commit(editor.value)) {
      showRevisions();
      $("revision").value = String(history.revisions.length - 1);
    }
  }
  function updateQuestionAvailability() {
    const cell = chosenCell && chosenCell.parentElement.querySelector("input").value.trim();
    $("question-button").disabled = !review.confirmed || !claim || !cell;
  }
  function resetQuestion() {
    $("question").hidden = true;
    $("question").textContent = "";
    updateQuestionAvailability();
  }
  function clearResult() {
    review.discard();
    ["before", "changes", "after"].forEach(id => {
      $(id).value = "";
      $(id).readOnly = false;
    });
    $("confirm").disabled = false;
    $("review-result").hidden = true;
    $("review-empty").hidden = false;
    resetQuestion();
  }

  document.querySelectorAll(".tab").forEach(button => button.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(tab => {
      const active = tab === button;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-pressed", String(active));
    });
    document.querySelectorAll(".panel").forEach(panel => { panel.hidden = panel.id !== button.dataset.panel; });
  }));
  editor.addEventListener("compositionstart", () => {
    clearTimeout(commitTimer);
    history.startComposition();
  });
  editor.addEventListener("compositionend", () => {
    history.endComposition();
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 700);
  });
  editor.addEventListener("input", event => {
    clearTimeout(commitTimer);
    if (!event.isComposing && !history.composing) commitTimer = setTimeout(commit, 700);
  });
  editor.addEventListener("blur", () => { if (!history.composing) commit(); });
  $("review-button").addEventListener("click", async () => {
    if (history.composing) {
      $("review-status").textContent = "글자 입력을 마친 후 다시 눌러 주세요.";
      return;
    }
    commit();
    const revisions = history.revisions;
    const selected = $("revision").value;
    if (!revisions.length || selected === "") {
      $("review-status").textContent = "먼저 글을 쓰거나 고쳐 주세요.";
      return;
    }
    const serial = ++reviewSerial;
    clearResult();
    busy = true;
    $("review-status").textContent = "고친 내용을 살펴보고 있어요. 글쓰기를 계속할 수 있어요.";
    try {
      const result = await review.request(revisions[Number(selected)]);
      if (serial !== reviewSerial) return;
      $("before").value = result.before;
      $("changes").value = result.changes;
      $("after").value = result.after;
      ["before", "changes", "after"].forEach(id => { $(id).readOnly = false; });
      $("confirm").disabled = false;
      $("review-result").hidden = false;
      $("review-empty").hidden = true;
      $("review-status").textContent = "내용을 직접 고치거나 버린 뒤 확인할 수 있어요.";
    } catch (error) {
      if (serial === reviewSerial) $("review-status").textContent = error.message || "다시 보기를 완료하지 못했어요.";
    } finally {
      if (serial === reviewSerial) { busy = false; updateQuestionAvailability(); }
    }
  });
  $("discard").addEventListener("click", () => {
    reviewSerial++;
    busy = false;
    clearResult();
    $("review-status").textContent = "결과를 버렸어요.";
  });
  $("confirm").addEventListener("click", () => {
    if (busy) return;
    review.confirm({ before: $("before").value, changes: $("changes").value, after: $("after").value });
    ["before", "changes", "after"].forEach(id => { $(id).readOnly = true; });
    $("confirm").disabled = true;
    $("review-status").textContent = "확인했어요. 주장과 표의 칸을 고른 뒤 질문을 요청할 수 있어요.";
    resetQuestion();
  });
  $("choose-claim").addEventListener("click", () => {
    const selection = editor.value.slice(editor.selectionStart, editor.selectionEnd).trim();
    if (!selection || !ReviewCore.sentences(editor.value).includes(selection)) {
      $("claim-display").textContent = "편집기에서 문장 전체를 선택해 주세요.";
      claim = "";
    } else {
      claim = selection;
      $("claim-display").textContent = selection;
    }
    $("pair-claim").textContent = claim || "아직 선택하지 않았어요.";
    resetQuestion();
  });
  document.querySelectorAll(".cell-choice").forEach(button => button.addEventListener("click", () => {
    document.querySelectorAll(".cell-choice").forEach(item => item.setAttribute("aria-pressed", String(item === button)));
    chosenCell = button;
    $("pair-cell").textContent = button.parentElement.querySelector("input").value.trim() || "내용을 입력해 주세요.";
    resetQuestion();
  }));
  document.querySelectorAll("td input").forEach(input => input.addEventListener("input", () => {
    if (chosenCell && chosenCell.parentElement.querySelector("input") === input) {
      $("pair-cell").textContent = input.value.trim() || "내용을 입력해 주세요.";
      resetQuestion();
    }
  }));
  $("question-button").addEventListener("click", () => {
    if (!review.confirmed || !claim || !chosenCell) return;
    const cell = chosenCell.parentElement.querySelector("input").value.trim();
    if (!cell) return;
    $("question").textContent = /줄|늘|변화|차이|증가|감소/u.test(claim)
      ? "이 칸만으로 문장에서 말한 변화의 양을 알 수 있을까요?"
      : "선택한 칸은 이 문장의 주장과 어떤 관련이 있나요?";
    $("question").hidden = false;
  });
  showRevisions();
})();
