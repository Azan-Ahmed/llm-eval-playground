'use strict';
/** Per-model aggregates and run-vs-run comparison (the headline feature). */

function aggregate(cells) {
  const byModel = new Map();
  for (const c of cells) {
    if (!byModel.has(c.modelId)) byModel.set(c.modelId, []);
    byModel.get(c.modelId).push(c);
  }
  const out = {};
  for (const [modelId, list] of byModel) {
    const scored = list.filter((c) => c.status !== 'cancelled');
    const ok = list.filter((c) => c.status === 'ok');
    const schemaCells = list.filter((c) => c.schemaValid !== undefined);
    out[modelId] = {
      modelId,
      cells: list.length,
      passed: scored.filter((c) => c.pass).length,
      errors: list.filter((c) => c.status === 'error').length,
      accuracy: scored.length ? scored.filter((c) => c.pass).length / scored.length : 0,
      avgScore: scored.length ? scored.reduce((s, c) => s + c.score, 0) / scored.length : 0,
      avgLatencyMs: ok.length ? ok.reduce((s, c) => s + c.latencyMs, 0) / ok.length : 0,
      totalCostUsd: list.reduce((s, c) => s + (c.costUsd || 0), 0),
      totalInputTokens: list.reduce((s, c) => s + (c.inputTokens || 0), 0),
      totalOutputTokens: list.reduce((s, c) => s + (c.outputTokens || 0), 0),
      schemaValidRate: schemaCells.length
        ? schemaCells.filter((c) => c.schemaValid).length / schemaCells.length : null,
    };
  }
  return out;
}

const keyOf = (c) => `${c.modelId}::${c.rowIndex}`;

/**
 * Compare run B against baseline run A, cell-by-cell (same model + row).
 * improved: fail→pass, regressed: pass→fail, unchanged: same verdict.
 * Cells present in only one run are reported as added/removed.
 */
function compareRuns(runA, runB) {
  const mapA = new Map((runA.cells || []).map((c) => [keyOf(c), c]));
  const mapB = new Map((runB.cells || []).map((c) => [keyOf(c), c]));
  const rows = [];
  let improved = 0; let regressed = 0; let unchanged = 0; let added = 0; let removed = 0;
  for (const [key, b] of mapB) {
    const a = mapA.get(key);
    if (!a) { added++; rows.push({ key, modelId: b.modelId, rowIndex: b.rowIndex, change: 'added', before: null, after: b.pass }); continue; }
    const change = !a.pass && b.pass ? 'improved' : a.pass && !b.pass ? 'regressed' : 'unchanged';
    if (change === 'improved') improved++; else if (change === 'regressed') regressed++; else unchanged++;
    rows.push({
      key, modelId: b.modelId, rowIndex: b.rowIndex, change,
      before: a.pass, after: b.pass,
      scoreDelta: b.score - a.score,
      latencyDeltaMs: b.latencyMs - a.latencyMs,
      costDeltaUsd: (b.costUsd || 0) - (a.costUsd || 0),
      input: b.input, expected: b.expected,
      outputBefore: a.output, outputAfter: b.output,
    });
  }
  for (const key of mapA.keys()) if (!mapB.has(key)) removed++;
  const aggA = aggregate(runA.cells || []);
  const aggB = aggregate(runB.cells || []);
  const modelDeltas = {};
  for (const modelId of new Set([...Object.keys(aggA), ...Object.keys(aggB)])) {
    const a = aggA[modelId]; const b = aggB[modelId];
    modelDeltas[modelId] = {
      accuracyDelta: (b ? b.accuracy : 0) - (a ? a.accuracy : 0),
      avgLatencyDeltaMs: (b ? b.avgLatencyMs : 0) - (a ? a.avgLatencyMs : 0),
      totalCostDeltaUsd: (b ? b.totalCostUsd : 0) - (a ? a.totalCostUsd : 0),
    };
  }
  rows.sort((x, y) => x.rowIndex - y.rowIndex || String(x.modelId).localeCompare(String(y.modelId)));
  return { summary: { improved, regressed, unchanged, added, removed }, rows, modelDeltas };
}

module.exports = { aggregate, compareRuns };
