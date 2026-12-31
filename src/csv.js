'use strict';
/**
 * RFC 4180-style CSV parser/serializer, implemented from scratch.
 * Handles: quoted fields, escaped quotes (""), commas and newlines
 * inside quotes, CRLF / LF / CR line endings, and a trailing newline.
 * Throws on an unterminated quoted field.
 */
function parseCSV(text) {
  if (typeof text !== 'string') throw new TypeError('parseCSV expects a string');
  const src = text.replace(/^\uFEFF/, ''); // strip BOM
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false; // distinguishes empty trailing line from a real row
  let i = 0;
  const pushField = () => { row.push(field); field = ''; fieldStarted = false; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"' && field === '' && !fieldStarted) {
      inQuotes = true; fieldStarted = true; i += 1; continue;
    }
    if (ch === ',') { pushField(); fieldStarted = false; i += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      pushRow(); i += 1; continue;
    }
    field += ch; fieldStarted = true; i += 1;
  }
  if (inQuotes) throw new Error('CSV parse error: unterminated quoted field');
  // Final row without trailing newline (skip a purely empty tail).
  if (fieldStarted || field !== '' || row.length > 0) pushRow();
  // Drop fully-empty rows (e.g. blank lines), keep rows with any content.
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** Parse CSV with a header row into an array of objects. */
function parseCSVObjects(text) {
  const rows = parseCSV(text);
  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0].map((h) => h.trim());
  const records = rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = r[idx] !== undefined ? r[idx] : ''; });
    return obj;
  });
  return { headers, records };
}

function escapeCSVField(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** Serialize array-of-arrays (or array-of-objects with `headers`) to CSV. */
function toCSV(rows, headers) {
  if (headers) {
    const lines = [headers.map(escapeCSVField).join(',')];
    for (const r of rows) lines.push(headers.map((h) => escapeCSVField(r[h])).join(','));
    return lines.join('\r\n') + '\r\n';
  }
  return rows.map((r) => r.map(escapeCSVField).join(',')).join('\r\n') + '\r\n';
}

module.exports = { parseCSV, parseCSVObjects, toCSV, escapeCSVField };
