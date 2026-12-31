'use strict';
const { validateSchema } = require('./schema');

/** Normalization for exact/contains: lowercase, collapse whitespace, strip wrapping quotes & trailing punctuation. */
function normalize(s) {
  return String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/^["'`]+|["'`]+$/g, '').replace(/[.!?]+$/, '').trim();
}

function firstNumber(s) {
  const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

/**
 * Mock LLM-judge: a clearly-labelled HEURISTIC, not a real judge.
 * Token-overlap F1 between expected and actual. A real judge would call a
 * model with a rubric (see docs/RESEARCH.md); that path is the
 * OpenAI-compatible adapter + a rubric prompt, documented in README.
 */
function heuristicJudge(expected, actual) {
  const tok = (s) => new Set(normalize(s).split(/[^a-z0-9\u0980-\u09FF]+/).filter(Boolean));
  const e = tok(expected); const a = tok(actual);
  if (e.size === 0) return { score: 0, detail: 'judge heuristic: empty expected' };
  let hit = 0; for (const t of e) if (a.has(t)) hit++;
  const precision = a.size ? hit / a.size : 0;
  const recall = hit / e.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { score: f1, detail: `judge heuristic (token-overlap F1, NOT a real LLM judge): F1=${f1.toFixed(3)}` };
}

/**
 * Grade one cell. config: { type, pattern?, tolerance?, threshold?, schema? }
 * row may carry its own schema which overrides config.schema for json-schema.
 * Returns { pass, score (0..1), detail, schemaValid? }
 */
function grade(config, row, actual) {
  const type = (config && config.type) || 'exact';
  const expected = row ? row.expected : '';
  const out = String(actual ?? '');
  switch (type) {
    case 'exact': {
      const pass = normalize(out) === normalize(expected);
      return { pass, score: pass ? 1 : 0, detail: pass ? 'normalized exact match' : `expected "${normalize(expected)}", got "${normalize(out)}"` };
    }
    case 'contains': {
      const pass = normalize(out).includes(normalize(expected)) && normalize(expected) !== '';
      return { pass, score: pass ? 1 : 0, detail: pass ? 'output contains expected' : 'output does not contain expected' };
    }
    case 'regex': {
      const pattern = config.pattern || expected;
      let re;
      try { re = new RegExp(pattern, config.flags || 'i'); }
      catch (err) { return { pass: false, score: 0, detail: `invalid regex: ${err.message}` }; }
      const pass = re.test(out);
      return { pass, score: pass ? 1 : 0, detail: pass ? `matches /${pattern}/` : `does not match /${pattern}/` };
    }
    case 'numeric': {
      const tol = config.tolerance !== undefined ? Number(config.tolerance) : 0.001;
      const e = firstNumber(expected); const a = firstNumber(out);
      if (e === null || a === null) return { pass: false, score: 0, detail: `numeric parse failed (expected=${e}, actual=${a})` };
      const diff = Math.abs(e - a);
      const pass = diff <= tol;
      return { pass, score: pass ? 1 : 0, detail: `expected ${e}, got ${a}, |diff|=${diff} (tolerance ${tol})` };
    }
    case 'json-schema': {
      const schema = (row && row.schema) || config.schema;
      if (!schema) return { pass: false, score: 0, schemaValid: false, detail: 'no schema provided (per-row schema or grader schema required)' };
      let parsed;
      try { parsed = JSON.parse(out.trim()); }
      catch { return { pass: false, score: 0, schemaValid: false, detail: 'output is not valid JSON' }; }
      const { valid, errors } = validateSchema(parsed, schema);
      return {
        pass: valid, score: valid ? 1 : 0, schemaValid: valid,
        detail: valid ? 'valid against schema' : errors.map((e) => `${e.path}: ${e.message}`).join('; '),
      };
    }
    case 'judge': {
      const threshold = config.threshold !== undefined ? Number(config.threshold) : 0.6;
      const { score, detail } = heuristicJudge(expected, out);
      return { pass: score >= threshold, score, detail: `${detail} (threshold ${threshold})` };
    }
    default:
      return { pass: false, score: 0, detail: `unknown grader type: ${type}` };
  }
}

const GRADER_TYPES = ['exact', 'contains', 'regex', 'numeric', 'json-schema', 'judge'];
module.exports = { grade, normalize, firstNumber, heuristicJudge, GRADER_TYPES };
