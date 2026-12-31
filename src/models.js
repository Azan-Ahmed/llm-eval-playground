'use strict';
/**
 * Model adapters.
 *
 * Mock models are DETERMINISTIC SIMULATIONS (seeded by a hash of the
 * prompt), not real LLMs. They use small heuristics for the bundled
 * sample tasks (sentiment keywords, person extraction, simple arithmetic)
 * so the demo produces meaningful pass/fail contrast offline. On arbitrary
 * prompts they fall back to "I don't know" — that limitation is honest
 * and documented; use the OpenAI-compatible adapter for real models.
 *
 * The OpenAI-compatible adapter talks to POST {baseUrl}/chat/completions
 * (OpenAI, Groq, OpenRouter, Ollama, vLLM, ...). The API key comes from
 * the per-run UI config or OPENAI_API_KEY env; the server never persists
 * or logs it (see server.js sanitizeModelConfig).
 */

function hashString(s) { // FNV-1a, stable across runs/processes
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal && signal.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
});

const POSITIVE = ['amazing', 'wonderful', 'love', 'excellent', 'great', 'happy', 'best', 'ভালো', 'খুশি', 'চমৎকার', 'সুন্দর'];
const NEGATIVE = ['terrible', 'dirty', 'rude', 'worst', 'awful', 'broke', 'hate', 'bad', 'খারাপ', 'হতাশ', 'বাজে'];

function solveSentiment(text) {
  const lower = text.toLowerCase();
  const pos = POSITIVE.some((w) => lower.includes(w));
  const neg = NEGATIVE.some((w) => lower.includes(w));
  if (pos && !neg) return 'positive';
  if (neg && !pos) return 'negative';
  return 'neutral';
}

function solveExtraction(text) {
  const ageMatch = text.match(/\b(\d{1,3})\b/);
  const age = ageMatch ? Number(ageMatch[1]) : null;
  const cityMatch = text.match(/(?:lives in|from|in)\s+([A-Z][a-zA-Z]+)/);
  const city = cityMatch ? cityMatch[1] : null;
  const nameMatch = text.match(/^([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)\s*(?:,|is\b)/)
    || text.match(/([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/);
  const name = nameMatch ? nameMatch[1].trim() : null;
  if (!name || age === null || !city) return null;
  return { name, age, city };
}

function solveMath(text) {
  const expr = text.match(/(-?\d+(?:\.\d+)?)\s*([+\-*/x×])\s*(-?\d+(?:\.\d+)?)/);
  const nums = (text.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
  const lower = text.toLowerCase();
  let result = null;
  if (expr && /[+\-*/x×]/.test(text.slice(expr.index, expr.index + expr[0].length)) && expr[2]) {
    const a = Number(expr[1]); const b = Number(expr[3]);
    result = { '+': a + b, '-': a - b, '*': a * b, x: a * b, '×': a * b, '/': b === 0 ? null : a / b }[expr[2]];
    // A bare "40 taka ... 3 rides" has no operator; the regex above only
    // fires when an operator is literally present between two numbers.
    if (!/[+\-*/x×]/.test(expr[0].replace(/^-?\d+(?:\.\d+)?/, '').replace(/-?\d+(?:\.\d+)?$/, ''))) result = null;
  }
  if (result === null && nums.length >= 2) {
    const [a, b] = nums;
    if (/shared|equally|divide|split/.test(lower)) result = b === 0 ? null : a / b;
    else if (/left|sold|remain|lost|gave away/.test(lower)) result = a - b;
    else if (/each|per|rows|every|total|altogether|in all/.test(lower)) result = a * b;
    else result = a + b;
  }
  if (result === null || !Number.isFinite(result)) return null;
  return Number.isInteger(result) ? String(result) : String(Math.round(result * 100) / 100);
}

/** Heuristic "understanding" shared by mocks. Returns { kind, answer, object? } */
function solve(prompt) {
  const text = String(prompt);
  const lower = text.toLowerCase();
  // The task input is usually after the last ':' or newline; heuristics scan
  // the whole prompt but sentiment keywords in instructions are excluded by
  // scanning only the segment after "Text:" when present.
  const inputPart = text.includes('Text:') ? text.slice(text.lastIndexOf('Text:') + 5) : text;
  if (/sentiment|classify/.test(lower) && /positive/.test(lower)) {
    return { kind: 'label', answer: solveSentiment(inputPart) };
  }
  if (/extract/.test(lower) && /json/.test(lower)) {
    const obj = solveExtraction(inputPart.trim());
    if (obj) return { kind: 'object', answer: `${obj.name}, ${obj.age}, ${obj.city}`, object: obj };
    return { kind: 'unknown', answer: "I don't know" };
  }
  if (/solve|how many|how much|number only/.test(lower)) {
    const ans = solveMath(inputPart);
    if (ans !== null) return { kind: 'number', answer: ans };
  }
  return { kind: 'unknown', answer: "I don't know" };
}

function corrupt(solved) { // mock-fast's deterministic mistakes
  if (solved.kind === 'label') return solved.answer === 'positive' ? 'negative' : 'positive';
  if (solved.kind === 'number') return String(Number(solved.answer) + 1);
  if (solved.kind === 'object') return `${solved.object.name}, ${solved.object.age + 1}, ${solved.object.city}`;
  return solved.answer;
}

const MODEL_CATALOG = [
  { id: 'mock-fast', kind: 'mock', label: 'mock-fast (terse, ~30% wrong)', description: 'Deterministic simulation: fast, terse, wrong on a seeded ~30% of prompts.', inputPer1k: 0.0002, outputPer1k: 0.0004 },
  { id: 'mock-smart', kind: 'mock', label: 'mock-smart (accurate on samples)', description: 'Deterministic simulation: heuristic solver, correct on the bundled sample tasks.', inputPer1k: 0.002, outputPer1k: 0.006 },
  { id: 'mock-json', kind: 'mock', label: 'mock-json (JSON output)', description: 'Deterministic simulation: always replies with JSON.', inputPer1k: 0.001, outputPer1k: 0.003 },
  { id: 'mock-flaky', kind: 'mock', label: 'mock-flaky (429s + slow first tries)', description: 'Deterministic simulation: seeded first-attempt 429s and slow responses to exercise retries/timeouts; succeeds on retry.', inputPer1k: 0.001, outputPer1k: 0.002 },
  { id: 'openai-compatible', kind: 'openai', label: 'OpenAI-compatible endpoint (real)', description: 'Real adapter: POST {baseUrl}/chat/completions. Needs base URL + model + key (UI per-run or env). Key is never persisted.', inputPer1k: 0.001, outputPer1k: 0.002 },
];

async function mockGenerate(config, { prompt, attempt = 0, signal }) {
  const h = hashString(config.id + '\n' + prompt);
  const baseDelay = config.delayMs !== undefined ? Number(config.delayMs)
    : { 'mock-fast': 5 + (h % 10), 'mock-smart': 20 + (h % 20), 'mock-json': 10 + (h % 10), 'mock-flaky': 8 + (h % 8) }[config.id] ?? 10;
  if (config.id === 'mock-flaky' && attempt === 0) {
    if (h % 3 === 0) {
      await sleep(Math.min(baseDelay, 5), signal);
      throw Object.assign(new Error('rate limited (simulated 429)'), { status: 429, retryAfterMs: 15 });
    }
    if (h % 5 === 0) await sleep(config.slowMs !== undefined ? Number(config.slowMs) : 400, signal); // timeout exercise
  }
  await sleep(baseDelay, signal);
  const solved = solve(prompt);
  let output;
  switch (config.id) {
    case 'mock-fast':
      output = (h % 10 < 3 ? corrupt(solved) : solved.answer).toLowerCase();
      break;
    case 'mock-json':
      output = solved.object ? JSON.stringify(solved.object)
        : JSON.stringify({ answer: solved.kind === 'number' ? Number(solved.answer) : solved.answer });
      break;
    default: // mock-smart, mock-flaky
      output = solved.object ? JSON.stringify(solved.object) : solved.answer;
  }
  return { output };
}

async function openAICompatibleGenerate(config, { system, prompt, signal }) {
  const baseUrl = String(config.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  let url;
  try { url = new URL(baseUrl + '/chat/completions'); } catch { throw new Error(`invalid base URL: ${baseUrl}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('base URL must be http(s)');
  const apiKey = config.apiKey || process.env.OPENAI_API_KEY || '';
  const model = config.model || process.env.OPENAI_MODEL || '';
  if (!model) throw new Error('openai-compatible: model name is required (UI config or OPENAI_MODEL)');
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });
  const res = await fetch(url, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({ model, messages, temperature: config.temperature !== undefined ? Number(config.temperature) : 0 }),
  });
  if (!res.ok) {
    const retryAfter = res.headers.get('retry-after');
    const err = new Error(`provider returned HTTP ${res.status}`);
    err.status = res.status;
    if (retryAfter && !Number.isNaN(Number(retryAfter))) err.retryAfterMs = Number(retryAfter) * 1000;
    throw err;
  }
  const data = await res.json();
  const output = data && data.choices && data.choices[0] && data.choices[0].message
    ? String(data.choices[0].message.content ?? '') : '';
  const usage = data && data.usage ? {
    inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens,
  } : undefined;
  return { output, usage };
}

/** config: { id, kind?, baseUrl?, model?, apiKey?, delayMs?, inputPer1k?, outputPer1k? } */
async function generate(config, args) {
  const catalog = MODEL_CATALOG.find((m) => m.id === config.id);
  const kind = config.kind || (catalog && catalog.kind) || 'mock';
  if (kind === 'openai') return openAICompatibleGenerate(config, args);
  if (!catalog) throw new Error(`unknown model: ${config.id}`);
  return mockGenerate(config, args);
}

/** Rough token estimate (~4 chars/token). Labelled an estimate everywhere. */
function estimateTokens(text) {
  const s = String(text ?? '');
  return s.length === 0 ? 0 : Math.max(1, Math.ceil(s.length / 4));
}
function estimateCost(config, inputTokens, outputTokens) {
  const catalog = MODEL_CATALOG.find((m) => m.id === config.id) || {};
  const inPrice = config.inputPer1k !== undefined ? Number(config.inputPer1k) : (catalog.inputPer1k || 0);
  const outPrice = config.outputPer1k !== undefined ? Number(config.outputPer1k) : (catalog.outputPer1k || 0);
  return (inputTokens / 1000) * inPrice + (outputTokens / 1000) * outPrice;
}

module.exports = { generate, MODEL_CATALOG, estimateTokens, estimateCost, hashString, solve };
