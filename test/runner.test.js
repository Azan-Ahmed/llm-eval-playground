'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runEval } = require('../src/runner');
const { generate } = require('../src/models');

const rows = [
  { input: 'The food was amazing!', expected: 'positive' },
  { input: 'Terrible, dirty and rude.', expected: 'negative' },
  { input: 'খাবারটা খুব ভালো ছিল।', expected: 'positive' },
];
const template = 'Classify the sentiment as positive, negative, or neutral. Reply with one word.\nText: {{input}}';

test('mock models are deterministic and distinct', async () => {
  const args = { prompt: template.replace('{{input}}', rows[0].input), attempt: 0 };
  const a = await generate({ id: 'mock-smart', delayMs: 0 }, args);
  const b = await generate({ id: 'mock-smart', delayMs: 0 }, args);
  assert.equal(a.output, 'positive');
  assert.deepEqual(a, b);
  const json = await generate({ id: 'mock-json', delayMs: 0 }, args);
  assert.deepEqual(JSON.parse(json.output), { answer: 'positive' });
});

test('end-to-end runEval with mock models: cells, grading, cost, events', async () => {
  const events = [];
  const { cells, status } = await runEval({
    rows, template, grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-smart', delayMs: 0 }, { id: 'mock-json', delayMs: 0 }],
    concurrency: 3, onEvent: (e) => events.push(e),
  });
  assert.equal(status, 'completed');
  assert.equal(cells.length, 6);
  assert.equal(events.filter((e) => e.type === 'cell').length, 6);
  assert.equal(events.at(-1).type, 'done');
  const smart = cells.filter((c) => c.modelId === 'mock-smart');
  assert.ok(smart.every((c) => c.pass), JSON.stringify(smart));
  assert.ok(cells.every((c) => c.costUsd > 0 && c.inputTokens > 0 && c.latencyMs >= 0));
  // mock-json wraps answers, so exact-match fails — the intended contrast.
  assert.ok(cells.filter((c) => c.modelId === 'mock-json').every((c) => !c.pass));
});

test('concurrency limit is respected', async () => {
  let inFlight = 0; let maxInFlight = 0;
  const slowGenerate = async () => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 25));
    inFlight--;
    return { output: 'positive' };
  };
  const many = Array.from({ length: 12 }, (_, i) => ({ input: `row ${i}`, expected: 'positive' }));
  const { cells } = await runEval({
    rows: many, template: '{{input}}', grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-smart' }], concurrency: 3, generate: slowGenerate,
  });
  assert.equal(cells.length, 12);
  assert.ok(maxInFlight <= 3, `max in-flight was ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, 'pool should actually parallelise');
});

test('retry with backoff: flaky 429 (Retry-After honoured) then success', async () => {
  const waits = [];
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 42 });
    if (calls === 2) throw Object.assign(new Error('boom'), { status: 500 });
    return { output: 'positive' };
  };
  const { cells } = await runEval({
    rows: [rows[0]], template, grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-flaky' }], maxRetries: 3, backoffBaseMs: 10,
    generate: flaky, sleep: async (ms) => { waits.push(ms); }, random: () => 0,
  });
  assert.equal(cells[0].status, 'ok');
  assert.equal(cells[0].attempts, 3);
  assert.equal(waits[0], 42); // Retry-After wins over backoff
  assert.equal(waits[1], 20); // exponential: 10 * 2^(2-1), jitter 0
});

test('mock-flaky eventually succeeds via retries (seeded failures)', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    input: `Review ${i}: the food was amazing and wonderful!`, expected: 'positive',
  }));
  const { cells, status } = await runEval({
    rows: many, template, grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-flaky', delayMs: 0, slowMs: 5 }],
    concurrency: 4, maxRetries: 2, backoffBaseMs: 1, timeoutMs: 2000,
  });
  assert.equal(status, 'completed');
  assert.ok(cells.every((c) => c.status === 'ok' && c.pass), JSON.stringify(cells.map((c) => [c.status, c.attempts, c.output])));
});

test('per-request timeout marks cell error after retries', async () => {
  const hang = () => new Promise(() => {}); // never resolves; timeout must fire
  const { cells } = await runEval({
    rows: [rows[0]], template, grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-smart' }], maxRetries: 1, timeoutMs: 30,
    backoffBaseMs: 1, generate: hang, sleep: async () => {},
  });
  assert.equal(cells[0].status, 'error');
  assert.equal(cells[0].attempts, 2);
  assert.match(cells[0].graderDetail, /timed out/);
});

test('cancellation stops the run and marks cells cancelled', async () => {
  const ctl = new AbortController();
  const slow = async (config, { signal }) => {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 200);
      signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
    return { output: 'positive' };
  };
  const many = Array.from({ length: 6 }, (_, i) => ({ input: `row ${i}`, expected: 'positive' }));
  const promise = runEval({
    rows: many, template: '{{input}}', grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-smart' }], concurrency: 2, generate: slow, signal: ctl.signal,
  });
  setTimeout(() => ctl.abort(), 30);
  const { cells, status } = await promise;
  assert.equal(status, 'cancelled');
  assert.ok(cells.some((c) => c.status === 'cancelled'));
});
