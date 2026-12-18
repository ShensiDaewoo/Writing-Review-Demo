(async function () {
  "use strict";
  const report = document.getElementById("report");
  let failures = 0;
  function assert(value, message) { if (!value) throw new Error(message); }
  async function test(name, fn) {
    try { await fn(); report.textContent += "통과: " + name + "\n"; }
    catch (error) { failures++; report.textContent += "실패: " + name + " — " + error.message + "\n"; }
  }
  await test("한글 조합 중에는 이력을 남기지 않음", () => {
    const history = ReviewCore.createHistory();
    history.startComposition();
    history.commit("ㅎ");
    history.commit("하");
    assert(history.revisions.length === 0, "조합 중 기록이 생겼어요.");
    history.endComposition();
    history.commit("한");
    assert(history.revisions.length === 1 && history.revisions[0].after === "한", "완성된 글자가 기록되지 않았어요.");
  });
  await test("삭제와 추가를 함께 표시", () => {
    const result = ReviewCore.compare("나는 사과를 먹었다.", "나는 배를 먹었다.");
    assert(result.includes("삭제: 사과를 → 추가: 배를"), result);
  });
  await test("이동한 구절을 표시", () => {
    const result = ReviewCore.compare("하나 둘 셋", "둘 셋 하나");
    assert(result.includes("이동: 하나"), result);
  });
  await test("확인 전 결과는 확인된 결과에 포함되지 않음", async () => {
    const state = ReviewCore.createReviewState(async () => "임시 문구");
    await state.request({ before: "가", after: "나" });
    assert(state.confirmed === null, "확인 전 결과가 공개되었어요.");
    state.discard();
    assert(state.confirmed === null, "버린 결과가 남았어요.");
    await state.request({ before: "가", after: "나" });
    state.confirm({ before: "가", changes: "직접 고친 말", after: "나" });
    assert(state.confirmed.changes === "직접 고친 말", "학생이 수정한 내용이 반영되지 않았어요.");
  });
  await test("오래된 분석이 나중 결과를 덮어쓰지 않음", async () => {
    let finish;
    const state = ReviewCore.createReviewState(revision => revision.before === "이전"
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve("새 결과"));
    const old = state.request({ before: "이전", after: "" }).catch(() => null);
    await state.request({ before: "새", after: "" });
    finish("오래된 결과");
    await old;
    state.confirm({ before: "새", changes: "새 결과", after: "" });
    assert(state.confirmed.changes === "새 결과", "오래된 결과가 새 결과를 덮어썼어요.");
  });
  await test("분석이 30초 이상 걸려도 편집기 입력이 가능", async () => {
    const frame = document.getElementById("app");
    if (frame.contentDocument.readyState !== "complete") await new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    win.ReviewCore.compare = () => new Promise(resolve => setTimeout(() => resolve("느린 결과"), 31000));
    const editor = doc.getElementById("writing");
    editor.value = "처음 문장입니다.";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    editor.dispatchEvent(new Event("blur"));
    doc.getElementById("review-button").click();
    await new Promise(resolve => setTimeout(resolve, 30000));
    assert(doc.getElementById("review-result").hidden, "30초 전에 분석이 끝났어요.");
    editor.value = "계속 쓰는 문장입니다.";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    assert(!editor.disabled && editor.value === "계속 쓰는 문장입니다.", "편집기를 사용할 수 없어요.");
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert(!doc.getElementById("review-result").hidden, "분석 결과가 나타나지 않았어요.");
  });
  report.textContent += "\n미실시: 종이 촬영 기능이 차단되어 있으므로 선택 구간 외 요청 거절과 실제 손글씨 성능은 검증할 수 없습니다.";
  document.getElementById("status").textContent = failures ? failures + "개 검사 실패" : "실행한 검사 통과";
  document.documentElement.dataset.testsDone = "true";
  document.documentElement.dataset.testFailures = String(failures);
})();
