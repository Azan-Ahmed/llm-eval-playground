'use strict';
/* XSS-safe: all user/model text is inserted via textContent / DOM nodes. */
const $ = (id) => document.getElementById(id);
const el = (tag, text, className) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (className) n.className = className;
  return n;
};
let samples = [];
let currentRunId = null;
let eventSource = null;
let cells = [];

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data });
  return data;
}
const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function currentSample() { return samples.find((s) => s.id === $('sampleSelect').value); }

async function init() {
  const [{ datasets }, { models }] = await Promise.all([api('/api/datasets'), api('/api/models')]);
  samples = datasets;
  for (const d of datasets) {
    const opt = el('option', d.name); opt.value = d.id; $('sampleSelect').append(opt);
  }
  const list = $('modelList');
  models.forEach((m, i) => {
    const label = el('label', undefined, 'model-opt');
    const box = document.createElement('input');
    box.type = 'checkbox'; box.value = m.id; box.dataset.kind = m.kind;
    box.checked = m.id === 'mock-smart' || m.id === 'mock-fast';
    const span = el('span');
    span.append(el('strong', m.label), el('small', `${m.description} Price table: $${m.inputPer1k}/1k in, $${m.outputPer1k}/1k out (estimate).`));
    label.append(box, span);
    list.append(label);
    void i;
  });
  applySample();
  await refreshHistory();
}

function applySample() {
  const s = currentSample();
  if (!s) return;
  $('sampleDesc').textContent = s.description;
  $('template').value = s.suggestedTemplate;
  $('graderType').value = s.suggestedGrader;
  updatePreview();
}

async function updatePreview() {
  const s = currentSample();
  const row = s && s.rows[0] ? s.rows[0] : { input: '(your first row)' };
  try {
    const r = await post('/api/preview', { template: $('template').value, row });
    $('preview').textContent = r.text;
    $('previewMsg').textContent = r.missing.length
      ? `Missing variables for row 1: ${r.missing.join(', ')} (left as {{…}} in the prompt)`
      : `Variables: ${r.variables.join(', ') || 'none'}`;
  } catch (err) { $('previewMsg').textContent = err.message; }
}

async function validateDataset() {
  const text = $('datasetText').value.trim();
  const box = $('datasetErrors');
  box.hidden = true; box.replaceChildren();
  if (!text) { $('datasetMsg').textContent = 'Empty box = the selected sample will be used.'; return true; }
  const r = await post('/api/datasets/parse', { text });
  if (r.errors.length) {
    box.hidden = false;
    box.append(el('strong', 'Dataset problems:'));
    const ul = el('ul');
    for (const e of r.errors) ul.append(el('li', `row ${e.row}: ${e.message}`));
    box.append(ul);
    $('datasetMsg').textContent = '';
    return false;
  }
  $('datasetMsg').textContent = `✓ ${r.rows.length} rows valid.`;
  return true;
}

function graderConfig() {
  const type = $('graderType').value;
  const param = $('graderParam').value.trim();
  const cfg = { type };
  if (param) {
    if (type === 'regex') cfg.pattern = param;
    else if (type === 'numeric') cfg.tolerance = Number(param);
    else if (type === 'judge') cfg.threshold = Number(param);
  } else if (type === 'numeric') cfg.tolerance = 0.01;
  return cfg;
}

function selectedModels() {
  return [...$('modelList').querySelectorAll('input:checked')].map((box) => {
    if (box.value !== 'openai-compatible') return { id: box.value };
    return {
      id: box.value, kind: 'openai',
      baseUrl: $('oaBaseUrl').value.trim() || undefined,
      model: $('oaModel').value.trim() || undefined,
      apiKey: $('oaKey').value || undefined,
      temperature: Number($('oaTemp').value),
    };
  });
}

function setStatus(text, progress) {
  $('statusReadout').textContent = text;
  if (progress) $('progressReadout').textContent = progress;
}

function renderCells() {
  const body = $('cellsBody');
  body.replaceChildren();
  const sorted = [...cells].sort((a, b) => a.rowIndex - b.rowIndex || a.modelId.localeCompare(b.modelId));
  for (const c of sorted) {
    const tr = el('tr');
    tr.tabIndex = 0;
    tr.setAttribute('aria-label', `Row ${c.rowIndex + 1}, ${c.modelId}, ${c.pass ? 'pass' : 'fail'}. Activate for diff.`);
    const verdict = c.status === 'ok' ? (c.pass ? 'PASS' : 'FAIL') : c.status.toUpperCase();
    tr.append(
      el('td', String(c.rowIndex + 1)),
      el('td', c.modelId),
      el('td', c.input),
      el('td', c.expected),
      el('td', c.output || (c.error ? `⚠ ${c.error}` : '')),
      el('td', verdict, `verdict ${c.pass ? 'pass' : 'fail'}`),
      el('td', `${c.latencyMs} ms`),
      el('td', `${c.inputTokens}+${c.outputTokens}`),
      el('td', `$${c.costUsd.toFixed(6)}`),
      el('td', String(c.attempts)),
    );
    const show = () => showDetail(c);
    tr.addEventListener('click', show);
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(); } });
    body.append(tr);
  }
}

async function showDetail(c) {
  $('cellDetail').hidden = false;
  $('detailMeta').textContent = `Row ${c.rowIndex + 1} · ${c.modelId} · ${c.status} · ${c.latencyMs} ms · ${c.attempts} attempt(s)`;
  $('detailGrader').textContent = `Grader: ${c.graderDetail}`;
  const { diff } = await post('/api/diff', { expected: c.expected, actual: c.output });
  const p = $('detailDiff');
  p.replaceChildren();
  for (const part of diff) {
    p.append(el('span', part.text, part.type === 'same' ? '' : `diff-${part.type}`), document.createTextNode(' '));
  }
  if (!diff.length) p.textContent = '(both empty)';
}

function renderAggregates(aggregates) {
  const wrap = $('aggregates');
  wrap.replaceChildren();
  for (const agg of Object.values(aggregates || {})) {
    const card = el('div', undefined, 'agg');
    card.append(el('h3', agg.modelId), el('div', `${Math.round(agg.accuracy * 100)}%`, 'big'));
    const dl = el('dl');
    const add = (k, v) => { dl.append(el('dt', k), el('dd', v)); };
    add('passed', `${agg.passed} / ${agg.cells}`);
    add('avg latency', `${agg.avgLatencyMs.toFixed(0)} ms`);
    add('est. cost', `$${agg.totalCostUsd.toFixed(6)}`);
    add('tokens (est.)', `${agg.totalInputTokens}+${agg.totalOutputTokens}`);
    if (agg.schemaValidRate !== null) add('schema-valid', `${Math.round(agg.schemaValidRate * 100)}%`);
    if (agg.errors) add('errors', String(agg.errors));
    card.append(dl);
    wrap.append(card);
  }
}

async function runEval() {
  if (!(await validateDataset())) { $('runMsg').textContent = 'Fix the dataset first.'; return; }
  const models = selectedModels();
  if (!models.length) { $('runMsg').textContent = 'Pick at least one model.'; return; }
  const text = $('datasetText').value.trim();
  const body = {
    name: $('runName').value.trim() || undefined,
    template: $('template').value,
    systemPrompt: $('systemPrompt').value,
    grader: graderConfig(), models,
    concurrency: Number($('concurrency').value),
    maxRetries: Number($('maxRetries').value),
    timeoutMs: Number($('timeoutMs').value),
    ...(text ? { datasetText: text, datasetName: 'pasted dataset' } : { sampleId: $('sampleSelect').value }),
  };
  $('runBtn').disabled = true; $('cancelBtn').disabled = false;
  cells = []; renderCells(); $('cellDetail').hidden = true; $('exportRow').hidden = true;
  try {
    const started = await post('/api/runs', body);
    currentRunId = started.id;
    setStatus('running', `0 / ${started.total} cells`);
    $('runMsg').textContent = `Run ${started.id} started — streaming live over SSE.`;
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`/api/runs/${started.id}/events`);
    eventSource.onmessage = async (msg) => {
      const event = JSON.parse(msg.data);
      if (event.type === 'cell') {
        cells.push(event.cell);
        renderCells();
        setStatus('running', `${event.completed} / ${event.total} cells`);
      } else if (event.type === 'done') {
        eventSource.close();
        setStatus(event.status, `${cells.length} cells`);
        $('runBtn').disabled = false; $('cancelBtn').disabled = true;
        const record = await api(`/api/runs/${currentRunId}`);
        cells = record.cells; renderCells(); renderAggregates(record.aggregates);
        $('exportRow').hidden = false;
        $('exportCsv').href = `/api/runs/${currentRunId}/export?format=csv`;
        $('exportJson').href = `/api/runs/${currentRunId}/export?format=json`;
        $('runMsg').textContent = `Run ${event.status}. Saved to history — tweak the prompt and run again, then compare.`;
        await refreshHistory(currentRunId);
      }
    };
    eventSource.onerror = () => { /* browser retries; done event closes cleanly */ };
  } catch (err) {
    $('runBtn').disabled = false; $('cancelBtn').disabled = true;
    setStatus('error');
    $('runMsg').textContent = err.data && err.data.errors
      ? err.data.errors.map((e) => `row ${e.row}: ${e.message}`).join('; ')
      : err.message;
  }
}

async function refreshHistory(selectB) {
  const { runs } = await api('/api/runs');
  const list = $('historyList');
  list.replaceChildren();
  for (const r of runs) {
    const acc = Object.values(r.aggregates || {}).map((a) => `${a.modelId} ${Math.round(a.accuracy * 100)}%`).join(' · ');
    const li = el('li');
    li.append(el('span', `${r.createdAt.slice(0, 19).replace('T', ' ')} — ${r.name} (${r.status}, ${r.grader})`),
      el('span', acc || '—'));
    list.append(li);
  }
  for (const select of [$('compareA'), $('compareB')]) {
    const prev = select.value;
    select.replaceChildren();
    for (const r of runs) {
      const opt = el('option', `${r.name} · ${r.createdAt.slice(5, 16).replace('T', ' ')} · ${r.id.slice(-6)}`);
      opt.value = r.id; select.append(opt);
    }
    if ([...select.options].some((o) => o.value === prev)) select.value = prev;
  }
  if (runs.length >= 2) { $('compareA').value = runs[1].id; $('compareB').value = runs[0].id; }
  if (selectB && runs.length >= 2) { $('compareB').value = selectB; $('compareA').value = runs.find((r) => r.id !== selectB).id; }
}

async function compare() {
  const a = $('compareA').value; const b = $('compareB').value;
  if (!a || !b || a === b) { $('compareMsg').textContent = 'Pick two different runs.'; return; }
  const r = await api(`/api/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`);
  $('compareMsg').textContent = '';
  const out = $('compareOut');
  out.replaceChildren();
  const summary = el('div', undefined, 'compare-summary');
  summary.append(
    el('span', `▲ improved ${r.summary.improved}`),
    el('span', `▼ regressed ${r.summary.regressed}`),
    el('span', `= unchanged ${r.summary.unchanged}`),
    el('span', `+ added ${r.summary.added} · − removed ${r.summary.removed}`),
  );
  out.append(summary);
  for (const [modelId, d] of Object.entries(r.modelDeltas)) {
    out.append(el('p', `${modelId}: accuracy ${(d.accuracyDelta * 100).toFixed(1)} pts · avg latency ${d.avgLatencyDeltaMs.toFixed(0)} ms · cost $${d.totalCostDeltaUsd.toFixed(6)}`, 'hint'));
  }
  const wrap = el('div', undefined, 'table-wrap');
  const table = el('table');
  const thead = el('thead'); const htr = el('tr');
  for (const h of ['#', 'Model', 'Change', 'Input', 'Expected', 'Output A', 'Output B']) htr.append(el('th', h));
  thead.append(htr);
  const tbody = el('tbody');
  for (const row of r.rows) {
    const tr = el('tr');
    const cls = row.change === 'improved' ? 'pass' : row.change === 'regressed' ? 'fail' : 'pending';
    tr.append(el('td', String(row.rowIndex + 1)), el('td', row.modelId),
      el('td', row.change, `verdict ${cls}`), el('td', row.input || ''),
      el('td', row.expected || ''), el('td', row.outputBefore ?? ''), el('td', row.outputAfter ?? ''));
    tbody.append(tr);
  }
  table.append(thead, tbody); wrap.append(table); out.append(wrap);
}

$('sampleSelect').addEventListener('change', applySample);
$('template').addEventListener('input', updatePreview);
$('validateBtn').addEventListener('click', validateDataset);
$('datasetFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (file) { $('datasetText').value = await file.text(); validateDataset(); }
});
$('runBtn').addEventListener('click', runEval);
$('cancelBtn').addEventListener('click', async () => {
  if (currentRunId) await post(`/api/runs/${currentRunId}/cancel`, {});
  setStatus('cancelling…');
});
$('compareBtn').addEventListener('click', compare);
$('refreshHistory').addEventListener('click', () => refreshHistory());
init().catch((err) => { $('runMsg').textContent = `Failed to load: ${err.message}`; });
