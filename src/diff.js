'use strict';
/**
 * Word-level diff via longest-common-subsequence (dynamic programming).
 * Returns [{ type: 'same'|'add'|'remove', text }] where "add" = word only
 * in actual, "remove" = word only in expected. Consecutive same-type
 * words are merged. Inputs are capped to keep the O(n*m) table sane.
 */
const MAX_WORDS = 600;
function tokenize(s) { return String(s ?? '').split(/\s+/).filter(Boolean); }

function wordDiff(expected, actual) {
  const a = tokenize(expected).slice(0, MAX_WORDS);
  const b = tokenize(actual).slice(0, MAX_WORDS);
  const n = a.length; const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const parts = [];
  const push = (type, word) => {
    const last = parts[parts.length - 1];
    if (last && last.type === type) last.text += ' ' + word;
    else parts.push({ type, text: word });
  };
  let i = 0; let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { push('same', a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push('remove', a[i]); i++; }
    else { push('add', b[j]); j++; }
  }
  while (i < n) { push('remove', a[i]); i++; }
  while (j < m) { push('add', b[j]); j++; }
  return parts;
}

module.exports = { wordDiff };
