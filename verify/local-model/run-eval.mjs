// REAL local-model verification: load Qwen2.5-0.5B-Instruct (q4, CPU)
// behind the OpenAI-compatible shim, then run real evals through the
// main app's own HTTP API + adapter (classification + JSON extraction),
// compare against mock-smart, and measure streaming TTFT/TPS.
// Usage: cd verify && npm install && npm run verify:model
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModel, startShim, MODEL_ID, DTYPE } from './shim.mjs';

const require = createRequire(import.meta.url);
const { createServer } = require('../../src/server.js');
const here = path.dirname(fileURLToPath(import.meta.url));

const results = { model: MODEL_ID, dtype: DTYPE, startedAt: new Date().toISOString() };
console.log(`Loading ${MODEL_ID} (${DTYPE}) — first run downloads weights into verify/.cache ...`);
const { generator, loadMs } = await loadModel();
results.loadMs = loadMs;
const cacheDir = path.join(here, '..', '.cache');
const dirSize = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true })
  .reduce((s, e) => s + (e.isDirectory() ? dirSize(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0) : 0;
results.cacheBytes = dirSize(cacheDir);
console.log(`Loaded in ${(loadMs / 1000).toFixed(1)}s; cache ${(results.cacheBytes / 1048576).toFixed(0)} MiB; RSS ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB`);

const { server: shim, port: shimPort } = await startShim(generator);
const app = createServer({ dataDir: path.join(here, '..', '.cache', 'app-data') });
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.address().port}`;
const realModel = {
  id: 'openai-compatible', kind: 'openai',
  baseUrl: `http://127.0.0.1:${shimPort}/v1`, model: MODEL_ID, apiKey: 'local-no-key-needed',
  inputPer1k: 0, outputPer1k: 0, // local inference: $0 marginal cost, stated explicitly
};

async function runEval(body) {
  const res = await fetch(base + '/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { id } = await res.json();
  await (await fetch(`${base}/api/runs/${id}/events`)).text(); // SSE until done
  return fetch(`${base}/api/runs/${id}`).then((r) => r.json());
}

// 1) Streaming TTFT / TPS straight against the shim.
{
  const t0 = Date.now(); let ttft = null; let text = ''; let usage = null; let timing = null;
  const res = await fetch(`http://127.0.0.1:${shimPort}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL_ID, stream: true, max_tokens: 48, messages: [{ role: 'user', content: 'In two sentences, why is Rajshahi famous for mangoes?' }] }),
  });
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const line of buf.split('\n')) {
      if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
      try {
        const j = JSON.parse(line.slice(6));
        const chunk = j.choices?.[0]?.delta?.content || '';
        if (chunk && ttft === null) ttft = Date.now() - t0;
        text += chunk; if (j.usage) usage = j.usage; if (j._timing) timing = j._timing;
      } catch { /* partial line */ }
    }
    buf = buf.slice(buf.lastIndexOf('\n') + 1);
  }
  const totalMs = Date.now() - t0;
  results.streaming = { ttftMs: ttft, totalMs, completionTokens: usage?.completion_tokens, tokensPerSec: usage ? +(usage.completion_tokens / (totalMs / 1000)).toFixed(2) : null, sample: text.trim().slice(0, 300) };
  console.log('streaming:', results.streaming);
}

// 2) Real eval: sentiment classification, real model vs mock-smart.
const classification = await runEval({
  name: 'verify: real local model vs mock-smart (sentiment)',
  sampleId: 'sentiment-bn-en',
  template: 'Classify the sentiment as positive, negative, or neutral. Reply with one word.\nText: {{input}}',
  grader: { type: 'exact' }, models: [realModel, { id: 'mock-smart' }], concurrency: 1, timeoutMs: 180000,
});
results.classification = {
  runId: classification.id, aggregates: classification.aggregates,
  realCells: classification.cells.filter((c) => c.modelId === 'openai-compatible')
    .map((c) => ({ input: c.input, expected: c.expected, output: c.output, pass: c.pass, latencyMs: c.latencyMs, inputTokens: c.inputTokens, outputTokens: c.outputTokens })),
};
console.log('classification aggregates:', JSON.stringify(classification.aggregates, null, 1));

// 3) Real eval: JSON extraction with schema grading.
const extraction = await runEval({
  name: 'verify: real local model (JSON extraction)',
  sampleId: 'json-extraction',
  template: 'Extract the person as JSON with keys name, age, city. Reply with JSON only.\nText: {{input}}',
  grader: { type: 'json-schema' }, models: [realModel, { id: 'mock-json' }], concurrency: 1, timeoutMs: 180000,
});
results.extraction = {
  runId: extraction.id, aggregates: extraction.aggregates,
  realCells: extraction.cells.filter((c) => c.modelId === 'openai-compatible')
    .map((c) => ({ input: c.input, output: c.output, pass: c.pass, schemaValid: c.schemaValid, detail: c.graderDetail, latencyMs: c.latencyMs })),
};
console.log('extraction aggregates:', JSON.stringify(extraction.aggregates, null, 1));

// 4) Prompt-change regression comparison with the REAL model: same
//    dataset, stricter template wording, compare cell by cell.
const classificationV2 = await runEval({
  name: 'verify: real local model, stricter prompt (sentiment v2)',
  sampleId: 'sentiment-bn-en',
  template: 'Classify the sentiment as positive, negative, or neutral. Reply with exactly one lowercase word and nothing else.\nText: {{input}}',
  grader: { type: 'exact' }, models: [realModel, { id: 'mock-smart' }], concurrency: 1, timeoutMs: 180000,
});
const cmp = await fetch(`${base}/api/compare?a=${classification.id}&b=${classificationV2.id}`).then((r) => r.json());
results.promptChangeComparison = { summary: cmp.summary, modelDeltas: cmp.modelDeltas, v2Aggregates: classificationV2.aggregates };
console.log('prompt-change compare:', cmp.summary, JSON.stringify(cmp.modelDeltas));

results.rssMiB = Math.round(process.memoryUsage().rss / 1048576);
fs.writeFileSync(path.join(here, 'results.json'), JSON.stringify(results, null, 2));
console.log('Wrote verify/local-model/results.json');
app.close(); shim.close();
process.exit(0);
