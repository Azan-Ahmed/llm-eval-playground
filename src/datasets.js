'use strict';
const { parseCSVObjects } = require('./csv');

/**
 * Dataset row: { input, expected, schema?, variables? }
 * validateDataset returns { rows, errors } with row-level (1-based) errors.
 * A row needs input, and expected OR a schema (schema-graded rows may have
 * no single expected string).
 */
function validateDataset(rawRows) {
  const errors = [];
  const rows = [];
  if (!Array.isArray(rawRows)) return { rows: [], errors: [{ row: 0, message: 'dataset must be an array of rows' }] };
  if (rawRows.length === 0) return { rows: [], errors: [{ row: 0, message: 'dataset is empty' }] };
  if (rawRows.length > 500) return { rows: [], errors: [{ row: 0, message: 'dataset exceeds 500 rows (local demo limit)' }] };
  rawRows.forEach((r, idx) => {
    const n = idx + 1;
    if (!r || typeof r !== 'object') { errors.push({ row: n, message: 'row is not an object' }); return; }
    const input = r.input === undefined || r.input === null ? '' : String(r.input);
    const expected = r.expected === undefined || r.expected === null ? '' : String(r.expected);
    let schema = r.schema;
    let variables = r.variables;
    if (typeof schema === 'string' && schema.trim() !== '') {
      try { schema = JSON.parse(schema); } catch { errors.push({ row: n, message: 'schema is not valid JSON' }); schema = undefined; }
    } else if (typeof schema === 'string') schema = undefined;
    if (typeof variables === 'string' && variables.trim() !== '') {
      try { variables = JSON.parse(variables); } catch { errors.push({ row: n, message: 'variables is not valid JSON' }); variables = undefined; }
    } else if (typeof variables === 'string') variables = undefined;
    if (variables !== undefined && (typeof variables !== 'object' || variables === null || Array.isArray(variables))) {
      errors.push({ row: n, message: 'variables must be a JSON object' }); variables = undefined;
    }
    if (input.trim() === '') errors.push({ row: n, message: 'missing input' });
    if (expected.trim() === '' && !schema) errors.push({ row: n, message: 'missing expected (and no schema)' });
    rows.push({ input, expected, ...(schema ? { schema } : {}), ...(variables ? { variables } : {}) });
  });
  return { rows: errors.length ? [] : rows, errors };
}

/**
 * Parse pasted/uploaded dataset text. format: 'csv' | 'json' (auto-detected
 * when omitted). CSV columns: input, expected, optional schema (JSON),
 * optional variables (JSON); any extra columns become template variables.
 */
function parseDatasetText(text, format) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { rows: [], errors: [{ row: 0, message: 'dataset text is empty' }] };
  const fmt = format || (trimmed.startsWith('[') || trimmed.startsWith('{') ? 'json' : 'csv');
  try {
    if (fmt === 'json') {
      const data = JSON.parse(trimmed);
      const arr = Array.isArray(data) ? data : data.rows;
      if (!Array.isArray(arr)) return { rows: [], errors: [{ row: 0, message: 'JSON dataset must be an array or { "rows": [...] }' }] };
      return validateDataset(arr);
    }
    const { headers, records } = parseCSVObjects(trimmed);
    if (!headers.includes('input')) {
      return { rows: [], errors: [{ row: 0, message: `CSV must have an "input" column (found: ${headers.join(', ') || 'none'})` }] };
    }
    const mapped = records.map((rec) => {
      const { input, expected, schema, variables, ...extra } = rec;
      let vars;
      if (variables && variables.trim()) vars = variables; // validated/parsed downstream
      const extraVars = Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== ''));
      if (Object.keys(extraVars).length && !vars) vars = extraVars;
      else if (Object.keys(extraVars).length && typeof vars === 'string') {
        try { vars = { ...JSON.parse(vars), ...extraVars }; } catch { /* downstream reports bad JSON */ }
      }
      return { input, expected, schema, variables: vars };
    });
    return validateDataset(mapped);
  } catch (err) {
    return { rows: [], errors: [{ row: 0, message: err.message }] };
  }
}

const PERSON_SCHEMA = {
  type: 'object', required: ['name', 'age', 'city'], additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1 },
    age: { type: 'integer', minimum: 0, maximum: 130 },
    city: { type: 'string', minLength: 1 },
  },
};

const SAMPLE_DATASETS = [
  {
    id: 'sentiment-bn-en',
    name: 'Sentiment classification (Bangla + English)',
    description: 'Label each review positive / negative / neutral. Suggested template: "Classify the sentiment as positive, negative, or neutral. Reply with one word.\\nText: {{input}}" — grader: exact.',
    suggestedTemplate: 'Classify the sentiment as positive, negative, or neutral. Reply with one word.\nText: {{input}}',
    suggestedGrader: 'exact',
    rows: [
      { input: 'The food was amazing and the service was wonderful!', expected: 'positive' },
      { input: 'Terrible experience, the room was dirty and staff were rude.', expected: 'negative' },
      { input: 'খাবারটা খুব ভালো ছিল, আমি খুব খুশি।', expected: 'positive' },
      { input: 'সার্ভিসটা খুব খারাপ, একদম হতাশ।', expected: 'negative' },
      { input: 'The meeting is scheduled for Tuesday at 10am.', expected: 'neutral' },
      { input: 'আজ আবহাওয়া মোটামুটি, বৃষ্টি হতে পারে।', expected: 'neutral' },
      { input: 'I love this phone, the camera is excellent.', expected: 'positive' },
      { input: 'Worst purchase ever, it broke in one day. Awful.', expected: 'negative' },
    ],
  },
  {
    id: 'json-extraction',
    name: 'JSON extraction (person records)',
    description: 'Extract name/age/city as JSON. Each row carries a JSON schema; use grader: json-schema. mock-json should pass, plain-text models should fail — that contrast is the point.',
    suggestedTemplate: 'Extract the person as JSON with keys name, age, city. Reply with JSON only.\nText: {{input}}',
    suggestedGrader: 'json-schema',
    rows: [
      { input: 'Rahim Uddin, age 24, lives in Dhaka.', expected: '{"name":"Rahim Uddin","age":24,"city":"Dhaka"}', schema: PERSON_SCHEMA },
      { input: 'Fatema Begum is 31 years old and lives in Rajshahi.', expected: '{"name":"Fatema Begum","age":31,"city":"Rajshahi"}', schema: PERSON_SCHEMA },
      { input: 'Karim, 19, from Chattogram, is a student.', expected: '{"name":"Karim","age":19,"city":"Chattogram"}', schema: PERSON_SCHEMA },
      { input: 'Nusrat Jahan, age 27, lives in Khulna.', expected: '{"name":"Nusrat Jahan","age":27,"city":"Khulna"}', schema: PERSON_SCHEMA },
    ],
  },
  {
    id: 'math-word-problems',
    name: 'Math word problems',
    description: 'Short arithmetic word problems. Grader: numeric (tolerance 0.01). Watch mock-fast go off-by-one on some rows.',
    suggestedTemplate: 'Solve the problem. Reply with the number only.\n{{input}}',
    suggestedGrader: 'numeric',
    rows: [
      { input: 'A rickshaw fare is 40 taka. Azan takes 3 rides. How much does he pay in total?', expected: '120' },
      { input: 'Sara had 85 mangoes and sold 37. How many are left?', expected: '48' },
      { input: 'A class has 6 rows with 7 students in each row. How many students?', expected: '42' },
      { input: '100 taka is shared equally among 4 friends. How much does each get?', expected: '25' },
      { input: 'Tanvir scored 18 + 24 marks in two quizzes. What is his total?', expected: '42' },
      { input: 'A bus travels 15 km each hour for 4 hours. How far does it go?', expected: '60' },
    ],
  },
];

module.exports = { validateDataset, parseDatasetText, SAMPLE_DATASETS };
