'use strict';
const { renderTemplate } = require('./template');
const { grade } = require('./graders');
const models = require('./models');

/**
 * Eval runner: bounded-concurrency worker pool over (row × model) cells.
 * - retries with exponential backoff + jitter; HTTP 429 honours
 *   Retry-After (err.retryAfterMs) when present
 * - per-attempt timeout via AbortController
 * - cancellation: pass an AbortSignal; in-flight attempts are aborted and
 *   unstarted cells are marked 'cancelled'
 * - onEvent(event) receives { type:'cell', cell } per completed cell and
 *   { type:'done', status } at the end (the server forwards these as SSE)
 * Dependencies (generate, sleep, random) are injectable for tests.
 */
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runEval(options) {
  const {
    rows, modelConfigs, template, systemPrompt = '', grader,
    concurrency = 4, maxRetries = 2, timeoutMs = 5000, backoffBaseMs = 100,
    onEvent = () => {}, signal,
    generate = models.generate, sleep = defaultSleep, random = Math.random,
  } = options;
  const poolSize = Math.max(1, Math.min(32, Math.floor(concurrency) || 1));
  const cells = [];
  const tasks = [];
  rows.forEach((row, rowIndex) => {
    modelConfigs.forEach((config) => tasks.push({ row, rowIndex, config }));
  });
  let next = 0;
  let cancelled = false;
  const isAborted = () => signal && signal.aborted;

  async function runCell({ row, rowIndex, config }) {
    const variables = { ...(row.variables || {}), input: row.input };
    const { text: prompt, missing } = renderTemplate(template, variables);
    const started = Date.now();
    let attempts = 0;
    let lastError = null;
    while (attempts <= maxRetries) {
      if (isAborted()) { cancelled = true; break; }
      attempts++;
      const attemptCtl = new AbortController();
      const onOuterAbort = () => attemptCtl.abort();
      if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
      const timer = setTimeout(() => attemptCtl.abort(), timeoutMs);
      try {
        const result = await Promise.race([
          generate(config, { system: systemPrompt, prompt, row, attempt: attempts - 1, signal: attemptCtl.signal }),
          new Promise((_, reject) => attemptCtl.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error(isAborted() ? 'cancelled' : `timed out after ${timeoutMs}ms`),
              { name: isAborted() ? 'AbortError' : 'TimeoutError' }));
          }, { once: true })),
        ]);
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
        const latencyMs = Date.now() - started;
        const inputTokens = (result.usage && result.usage.inputTokens) || models.estimateTokens((systemPrompt || '') + prompt);
        const outputTokens = (result.usage && result.usage.outputTokens) || models.estimateTokens(result.output);
        const graded = grade(grader, row, result.output);
        return {
          rowIndex, modelId: config.id, modelLabel: config.label || config.id,
          input: row.input, expected: row.expected, prompt,
          ...(missing.length ? { missingVariables: missing } : {}),
          output: result.output, status: 'ok', attempts, latencyMs,
          inputTokens, outputTokens, costUsd: models.estimateCost(config, inputTokens, outputTokens),
          pass: graded.pass, score: graded.score, graderDetail: graded.detail,
          ...(graded.schemaValid !== undefined ? { schemaValid: graded.schemaValid } : {}),
        };
      } catch (err) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
        lastError = err;
        if (isAborted() || err.name === 'AbortError' && isAborted()) { cancelled = true; break; }
        if (attempts > maxRetries) break;
        // Backoff: Retry-After wins for 429; otherwise exp backoff + jitter.
        const wait = err.status === 429 && err.retryAfterMs !== undefined
          ? err.retryAfterMs
          : backoffBaseMs * 2 ** (attempts - 1) + Math.floor(random() * backoffBaseMs);
        await sleep(wait);
      }
    }
    const latencyMs = Date.now() - started;
    if (cancelled || isAborted()) {
      return {
        rowIndex, modelId: config.id, modelLabel: config.label || config.id,
        input: row.input, expected: row.expected, prompt, output: '',
        status: 'cancelled', attempts, latencyMs, inputTokens: 0, outputTokens: 0,
        costUsd: 0, pass: false, score: 0, graderDetail: 'cancelled',
      };
    }
    return {
      rowIndex, modelId: config.id, modelLabel: config.label || config.id,
      input: row.input, expected: row.expected, prompt, output: '',
      status: 'error', attempts, latencyMs, inputTokens: 0, outputTokens: 0,
      costUsd: 0, pass: false, score: 0,
      graderDetail: `model error after ${attempts} attempt(s): ${lastError ? lastError.message : 'unknown'}`,
      error: lastError ? lastError.message : 'unknown error',
      ...(lastError && lastError.status ? { errorStatus: lastError.status } : {}),
    };
  }

  async function worker() {
    while (next < tasks.length) {
      const task = tasks[next++];
      const cell = await runCell(task);
      cells.push(cell);
      onEvent({ type: 'cell', cell, completed: cells.length, total: tasks.length });
    }
  }
  await Promise.all(Array.from({ length: Math.min(poolSize, tasks.length || 1) }, worker));
  cells.sort((a, b) => a.rowIndex - b.rowIndex || String(a.modelId).localeCompare(String(b.modelId)));
  const status = cancelled || isAborted() ? 'cancelled' : 'completed';
  onEvent({ type: 'done', status, completed: cells.length, total: tasks.length });
  return { cells, status };
}

module.exports = { runEval };
