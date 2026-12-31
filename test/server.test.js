'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server');

async function boot(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-playground-'));
  const server = createServer({ dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { base: `http://127.0.0.1:${server.address().port}`, dataDir };
}
const postJson = async (base, p, body) => {
  const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
};

/** Consume an SSE stream until the done event; return all events. */
async function consumeSSE(url) {
  const res = await fetch(url);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const text = await res.text(); // server ends the stream on done
  return text.split('\n\n').filter(Boolean).map((chunk) => JSON.parse(chunk.replace(/^data: /, '')));
}

test('HTTP end-to-end: sample eval run over SSE, history, export, compare', async (t) => {
  const { base, dataDir } = await boot(t);
  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.ok, true);
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /llm-eval-playground/);

  const runBody = {
    sampleId: 'sentiment-bn-en',
    template: 'Classify the sentiment as positive, negative, or neutral. Reply with one word.\nText: {{input}}',
    grader: { type: 'exact' },
    models: [{ id: 'mock-smart', delayMs: 0 }, { id: 'mock-fast', delayMs: 0 }],
    concurrency: 4,
  };
  const started = await postJson(base, '/api/runs', runBody);
  assert.equal(started.status, 201);
  assert.equal(started.data.total, 16);
  const events = await consumeSSE(`${base}/api/runs/${started.data.id}/events`);
  assert.equal(events.filter((e) => e.type === 'cell').length, 16);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).status, 'completed');

  const record = await (await fetch(`${base}/api/runs/${started.data.id}`)).json();
  assert.equal(record.status, 'completed');
  assert.equal(record.aggregates['mock-smart'].accuracy, 1);
  assert.ok(record.aggregates['mock-fast'].accuracy <= 1);
  // persisted under data/runs/
  assert.ok(fs.existsSync(path.join(dataDir, 'runs', `${started.data.id}.json`)));

  const csv = await (await fetch(`${base}/api/runs/${started.data.id}/export?format=csv`)).text();
  assert.match(csv, /^rowIndex,modelId,input,expected,output/);
  assert.equal(csv.trim().split('\r\n').length, 17);

  // Second run with a broken template -> comparison must show regressions.
  const started2 = await postJson(base, '/api/runs', { ...runBody, name: 'broken prompt', template: 'Say hello.\nText: {{input}}' });
  await consumeSSE(`${base}/api/runs/${started2.data.id}/events`);
  const cmp = await (await fetch(`${base}/api/compare?a=${started.data.id}&b=${started2.data.id}`)).json();
  assert.ok(cmp.summary.regressed > 0, JSON.stringify(cmp.summary));
  assert.ok(cmp.modelDeltas['mock-smart'].accuracyDelta < 0);

  const history = await (await fetch(base + '/api/runs')).json();
  assert.equal(history.runs.length, 2);
});

test('validation errors and dataset parse endpoint', async (t) => {
  const { base } = await boot(t);
  const bad = await postJson(base, '/api/runs', { rows: [{ input: '', expected: '' }], models: [{ id: 'mock-smart' }] });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.errors.length >= 1);
  const parsed = await postJson(base, '/api/datasets/parse', { text: 'input,expected\n"a,b",positive' });
  assert.equal(parsed.data.rows[0].input, 'a,b');
  const unknown = await postJson(base, '/api/runs', { sampleId: 'nope', models: [{ id: 'mock-smart' }] });
  assert.equal(unknown.status, 400);
});

test('OpenAI-compatible adapter against a local stub; key never persisted', async (t) => {
  // A real HTTP stub implementing POST /v1/chat/completions — exercises the
  // adapter's request shape, auth header, usage parsing, and 429 handling
  // without any external service or real key.
  let calls = 0; let sawAuth = null;
  const stub = http.createServer((req, res) => {
    calls++;
    sawAuth = req.headers.authorization;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, 'stub-model');
      if (calls === 1) {
        res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'slow down' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'positive' } }],
        usage: { prompt_tokens: 11, completion_tokens: 1 },
      }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());

  const { base, dataDir } = await boot(t);
  const started = await postJson(base, '/api/runs', {
    rows: [{ input: 'amazing food', expected: 'positive' }],
    template: 'Classify: {{input}}',
    grader: { type: 'exact' },
    models: [{
      id: 'openai-compatible', kind: 'openai',
      baseUrl: `http://127.0.0.1:${stub.address().port}/v1`,
      model: 'stub-model', apiKey: 'sk-test-secret-do-not-save',
    }],
    maxRetries: 2,
  });
  assert.equal(started.status, 201);
  await consumeSSE(`${base}/api/runs/${started.data.id}/events`);
  const record = await (await fetch(`${base}/api/runs/${started.data.id}`)).json();
  assert.equal(record.cells[0].pass, true);
  assert.equal(record.cells[0].attempts, 2); // 429 retried
  assert.equal(record.cells[0].inputTokens, 11); // provider usage used, not estimate
  assert.equal(sawAuth, 'Bearer sk-test-secret-do-not-save');
  const onDisk = fs.readFileSync(path.join(dataDir, 'runs', `${started.data.id}.json`), 'utf8');
  assert.ok(!onDisk.includes('sk-test-secret-do-not-save'), 'API key must never be persisted');
  assert.ok(!JSON.stringify(record).includes('sk-test-secret-do-not-save'));
});
