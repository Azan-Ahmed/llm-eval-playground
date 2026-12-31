'use strict';
/** Prompt templates with {{variable}} substitution. */
const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

function extractVariables(template) {
  const seen = [];
  for (const m of String(template || '').matchAll(VAR_RE)) {
    if (!seen.includes(m[1])) seen.push(m[1]);
  }
  return seen;
}

/**
 * Render a template. Returns { text, missing } where `missing` lists
 * variables with no value (they are left as {{name}} in the text so the
 * problem is visible in preview instead of silently blank).
 */
function renderTemplate(template, variables = {}) {
  const missing = [];
  const text = String(template || '').replace(VAR_RE, (whole, name) => {
    if (Object.prototype.hasOwnProperty.call(variables, name) && variables[name] !== undefined && variables[name] !== null) {
      return String(variables[name]);
    }
    if (!missing.includes(name)) missing.push(name);
    return whole;
  });
  return { text, missing };
}

module.exports = { extractVariables, renderTemplate };
