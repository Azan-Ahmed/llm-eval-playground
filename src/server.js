'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseDatasetText, validateDataset, SAMPLE_DATASETS } = require('./datasets');
const { renderTemplate, extractVariables } = require('./template');
const { MODEL_CATALOG } = require('./models');
const { GRADER_TYPES } = require('./graders');
const { runEval } = require('./runner');
const { aggregate, compareRuns } = require('./aggregate');
const { wordDiff } = require('./diff');
const { toCSV } = require('./csv');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/styles.css': 'styles.css' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const MAX_BODY = 2 * 1024 * 1024;

function sanitizeModelConfig(c) {
  // API keys are used for the run only: never persisted, never echoed back.
  const { apiKey, ...rest } = c || {};
  return rest;
}

function createServer({ dataDir } = {}) {
  const runsDir = path.join(dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const runs = new Map(); // id -> { record, events, listeners:Set, abort }
  // Load persisted history.
  for (const file of fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'))) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
      if (record && record.id) runs.set(record.id, { record, events: [], listeners: new Set(), abort: null });
    } catch { /* skip corrupt file */ }
  }

  function persist(record) {
    fs.writeFileSync(path.join(runsDir, `${record.id}.json`), JSON.stringify(record, null, 2));
  }
  function emit(entry, event) {
    entry.events.push(event);
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of entry.listeners) res.write(payload);
    if (event.type === 'done') for (const res of entry.listeners) res.end();
    if (event.type === 'done') entry.listeners.clear();
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('request body too large (2MB limit)'), { status: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(Object.assign(new Error('request body is not valid JSON'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }

  async function startRun(body) {
    let rows; let datasetName = body.datasetName || 'custom dataset';
    if (body.sampleId) {
      const sample = SAMPLE_DATASETS.find((d) => d.id === body.sampleId);
      if (!sample) throw Object.assign(new Error(`unknown sample dataset: ${body.sampleId}`), { status: 400 });
      rows = sample.rows; datasetName = sample.name;
    } else if (body.datasetText !== undefined) {
      const parsed = parseDatasetText(body.datasetText, body.datasetFormat);
      if (parsed.errors.length) throw Object.assign(new Error('dataset validation failed'), { status: 400, errors: parsed.errors });
      rows = parsed.rows;
    } else {
      const validated = validateDataset(body.rows);
      if (validated.errors.length) throw Object.assign(new Error('dataset validation failed'), { status: 400, errors: validated.errors });
      rows = validated.rows;
    }
    const template = String(body.template || '{{input}}');
    if (template.length > 10000) throw Object.assign(new Error('template too long'), { status: 400 });
    const grader = body.grader && typeof body.grader === 'object' ? body.grader : { type: 'exact' };
    if (!GRADER_TYPES.includes(grader.type)) throw Object.assign(new Error(`unknown grader type: ${grader.type}`), { status: 400 });
    const modelConfigs = Array.isArray(body.models) ? body.models : [];
    if (!modelConfigs.length || modelConfigs.length > 8) throw Object.assign(new Error('select between 1 and 8 model configs'), { status: 400 });
    for (const c of modelConfigs) {
      if (!c || !MODEL_CATALOG.some((m) => m.id === c.id)) throw Object.assign(new Error(`unknown model: ${c && c.id}`), { status: 400 });
    }
    const concurrency = clampInt(body.concurrency, 1, 32, 4);
    const maxRetries = clampInt(body.maxRetries, 0, 5, 2);
    const timeoutMs = clampInt(body.timeoutMs, 50, 120000, 5000);
    const id = `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const record = {
      id, name: String(body.name || datasetName).slice(0, 120), datasetName,
      createdAt: new Date().toISOString(), status: 'running',
      template, systemPrompt: String(body.systemPrompt || ''), grader,
      models: modelConfigs.map(sanitizeModelConfig),
      concurrency, maxRetries, timeoutMs,
      rowCount: rows.length, cells: [], aggregates: {},
    };
    const abort = new AbortController();
    const entry = { record, events: [], listeners: new Set(), abort };
    runs.set(id, entry);
    emit(entry, { type: 'started', runId: id, total: rows.length * modelConfigs.length });
    // Fire and forget; progress streams over SSE, result persists to data/.
    runEval({
      rows, modelConfigs, template, systemPrompt: record.systemPrompt, grader,
      concurrency, maxRetries, timeoutMs, signal: abort.signal,
      onEvent: (event) => {
        if (event.type === 'cell') record.cells.push(event.cell);
        emit(entry, event);
      },
    }).then(({ cells, status }) => {
      record.cells = cells; record.status = status;
      record.finishedAt = new Date().toISOString();
      record.aggregates = aggregate(cells);
      persist(record);
    }).catch((err) => {
      record.status = 'error'; record.error = err.message;
      record.finishedAt = new Date().toISOString();
      persist(record);
      emit(entry, { type: 'done', status: 'error', error: err.message });
    });
    return record;
  }
  function clampInt(v, min, max, dflt) {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('content-security-policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:");
      if (req.method === 'GET' && STATIC[p]) {
        const file = path.join(PUBLIC_DIR, STATIC[p]);
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] });
        return res.end(fs.readFileSync(file));
      }
      if (req.method === 'GET' && p === '/api/health') return sendJson(res, 200, { ok: true, runs: runs.size });
      if (req.method === 'GET' && p === '/api/models') return sendJson(res, 200, { models: MODEL_CATALOG, graders: GRADER_TYPES });
      if (req.method === 'GET' && p === '/api/datasets') return sendJson(res, 200, { datasets: SAMPLE_DATASETS });
      if (req.method === 'POST' && p === '/api/datasets/parse') {
        const body = await readBody(req);
        return sendJson(res, 200, parseDatasetText(body.text, body.format));
      }
      if (req.method === 'POST' && p === '/api/preview') {
        const body = await readBody(req);
        const row = body.row || { input: '' };
        const variables = { ...(row.variables || {}), input: row.input };
        const rendered = renderTemplate(String(body.template || ''), variables);
        return sendJson(res, 200, { ...rendered, variables: extractVariables(String(body.template || '')) });
      }
      if (req.method === 'POST' && p === '/api/diff') {
        const body = await readBody(req);
        return sendJson(res, 200, { diff: wordDiff(body.expected, body.actual) });
      }
      if (req.method === 'POST' && p === '/api/runs') {
        const record = await startRun(await readBody(req));
        return sendJson(res, 201, { id: record.id, status: record.status, total: record.rowCount * record.models.length });
      }
      if (req.method === 'GET' && p === '/api/runs') {
        const list = [...runs.values()].map(({ record }) => ({
          id: record.id, name: record.name, datasetName: record.datasetName,
          createdAt: record.createdAt, status: record.status, rowCount: record.rowCount,
          models: record.models.map((m) => m.id), grader: record.grader.type,
          aggregates: record.aggregates,
        })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(res, 200, { runs: list });
      }
      if (req.method === 'GET' && p === '/api/compare') {
        const a = runs.get(url.searchParams.get('a')); const b = runs.get(url.searchParams.get('b'));
        if (!a || !b) return sendJson(res, 404, { error: 'both runs a and b must exist' });
        return sendJson(res, 200, compareRuns(a.record, b.record));
      }
      const runMatch = p.match(/^\/api\/runs\/([\w-]+)(\/events|\/cancel|\/export)?$/);
      if (runMatch) {
        const entry = runs.get(runMatch[1]);
        if (!entry) return sendJson(res, 404, { error: 'run not found' });
        const sub = runMatch[2] || '';
        if (req.method === 'GET' && sub === '') return sendJson(res, 200, entry.record);
        if (req.method === 'POST' && sub === '/cancel') {
          if (entry.abort) entry.abort.abort();
          return sendJson(res, 200, { id: entry.record.id, cancelling: true });
        }
        if (req.method === 'GET' && sub === '/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          for (const event of entry.events) res.write(`data: ${JSON.stringify(event)}\n\n`);
          if (entry.record.status !== 'running') {
            // Replay finished run: synthesize done if it was loaded from disk.
            if (!entry.events.some((e) => e.type === 'done')) {
              res.write(`data: ${JSON.stringify({ type: 'done', status: entry.record.status })}\n\n`);
            }
            return res.end();
          }
          entry.listeners.add(res);
          req.on('close', () => entry.listeners.delete(res));
          return;
        }
        if (req.method === 'GET' && sub === '/export') {
          const format = url.searchParams.get('format') || 'json';
          if (format === 'csv') {
            const headers = ['rowIndex', 'modelId', 'input', 'expected', 'output', 'status', 'pass', 'score', 'latencyMs', 'attempts', 'inputTokens', 'outputTokens', 'costUsd', 'graderDetail'];
            res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${entry.record.id}.csv"` });
            return res.end(toCSV(entry.record.cells, headers));
          }
          res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${entry.record.id}.json"` });
          return res.end(JSON.stringify(entry.record, null, 2));
        }
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, err.status || 500, { error: err.message, ...(err.errors ? { errors: err.errors } : {}) });
    }
  });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4173);
  createServer().listen(port, () => {
    console.log(`llm-eval-playground listening on http://localhost:${port}`);
    console.log('Mock models are deterministic simulations. Set OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL for a real endpoint.');
  });
}
module.exports = { createServer, sanitizeModelConfig };
