(function (root) {
  "use strict";

  function sentences(text) {
    return text.split(/(?<=[.!?。！？])\s+|\n+/u).map(part => part.trim()).filter(Boolean);
  }

  function createHistory() {
    let composing = false;
    let previous = [];
    const revisions = [];
    return {
      startComposition() { composing = true; },
      endComposition() { composing = false; },
      get composing() { return composing; },
      get revisions() { return revisions.slice(); },
      commit(text) {
        if (composing) return false;
        const next = sentences(text);
        const count = Math.max(previous.length, next.length);
        let changed = false;
        for (let i = 0; i < count; i++) {
          const before = previous[i] || "";
          const after = next[i] || "";
          if (before !== after) {
            revisions.push({ before, after });
            changed = true;
          }
        }
        previous = next;
        return changed;
      }
    };
  }

  function compare(before, after) {
    const a = before.match(/\S+/gu) || [];
    const b = after.match(/\S+/gu) || [];
    if (a.length > 200 || b.length > 200) throw new Error("문장이 너무 길어 비교할 수 없어요. 문장을 나누어 다시 시도해 주세요.");
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const groups = [];
    let removed = [], added = [], i = 0, j = 0;
    function flush() {
      if (removed.length || added.length) groups.push({ removed: removed.join(" "), added: added.join(" ") });
      removed = []; added = [];
    }
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; }
      else if (j < b.length && (i === a.length || dp[i][j + 1] > dp[i + 1][j])) added.push(b[j++]);
      else removed.push(a[i++]);
    }
    flush();
    const moves = [];
    for (let x = 0; x < groups.length; x++) {
      const deleted = groups[x].removed;
      if (!deleted) continue;
      const candidates = groups.map((group, index) => ({ group, index })).filter(item => item.index !== x && item.group.added === deleted);
      const sources = groups.filter(group => group.removed === deleted);
      if (candidates.length === 1 && sources.length === 1) {
        moves.push(deleted);
        groups[x].removed = "";
        groups[candidates[0].index].added = "";
      }
    }
    const lines = groups.filter(group => group.removed || group.added).map(group =>
      "삭제: " + (group.removed || "없음") + " → 추가: " + (group.added || "없음"));
    moves.forEach(text => lines.push("이동: " + text));
    return lines.length ? lines.join("\n") : "바뀐 부분이 없어요.";
  }

  function createReviewState(analyze) {
    let pending = null;
    let confirmed = null;
    let serial = 0;
    return {
      async request(revision) {
        const requestSerial = ++serial;
        confirmed = null;
        pending = null;
        const result = await analyze(revision);
        if (requestSerial !== serial) throw new Error("이전 다시 보기 요청이 취소되었어요.");
        pending = { before: revision.before, changes: result, after: revision.after };
        return { ...pending };
      },
      confirm(edited) {
        if (!pending) throw new Error("확인할 결과가 없어요.");
        confirmed = { before: edited.before, changes: edited.changes, after: edited.after };
        pending = null;
      },
      discard() { serial++; pending = null; confirmed = null; },
      get confirmed() { return confirmed && { ...confirmed }; }
    };
  }

  root.ReviewCore = { sentences, createHistory, compare, createReviewState };
})(window);
