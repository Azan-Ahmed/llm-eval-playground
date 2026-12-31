'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCSV, parseCSVObjects, toCSV } = require('../src/csv');
const { renderTemplate, extractVariables } = require('../src/template');
const { validateSchema } = require('../src/schema');
const { grade, normalize } = require('../src/graders');
const { wordDiff } = require('../src/diff');
const { parseDatasetText, validateDataset, SAMPLE_DATASETS } = require('../src/datasets');
const { aggregate, compareRuns } = require('../src/aggregate');

test('CSV: quoted fields, embedded commas/newlines, escaped quotes, CRLF', () => {
  const text = 'input,expected\r\n"Great food, lovely staff",positive\r\n"Line one\nLine two",neutral\r\n"She said ""wow""",positive\r\n';
  const { headers, records } = parseCSVObjects(text);
  assert.deepEqual(headers, ['input', 'expected']);
  assert.equal(records.length, 3);
  assert.equal(records[0].input, 'Great food, lovely staff');
  assert.equal(records[1].input, 'Line one\nLine two');
  assert.equal(records[2].input, 'She said "wow"');
  assert.deepEqual(parseCSV('a,b\n1,2'), [['a', 'b'], ['1', '2']]); // no trailing newline
  assert.throws(() => parseCSV('"unterminated'), /unterminated/);
});

test('CSV: serializer round-trips tricky values', () => {
  const rows = [{ a: 'x,y', b: 'he said "hi"\nbye' }, { a: 'plain', b: '' }];
  const { records } = parseCSVObjects(toCSV(rows, ['a', 'b']));
  assert.deepEqual(records, rows);
});

test('template: substitution, whitespace tolerance, missing reported', () => {
  const { text, missing } = renderTemplate('Hi {{ name }}, city={{city}}, {{input}}', { name: 'Azan', input: 'hello' });
  assert.equal(text, 'Hi Azan, city={{city}}, hello');
  assert.deepEqual(missing, ['city']);
  assert.deepEqual(extractVariables('{{a}} {{b}} {{a}}'), ['a', 'b']);
});

test('dataset parsing: CSV extra columns become variables; row errors reported', () => {
  const ok = parseDatasetText('input,expected,city\n"Hello, there",positive,Dhaka');
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.rows[0].variables.city, 'Dhaka');
  const bad = parseDatasetText('input,expected\n,positive\nhello,');
  assert.equal(bad.rows.length, 0);
  assert.ok(bad.errors.some((e) => e.row === 1 && /input/.test(e.message)));
  assert.ok(bad.errors.some((e) => e.row === 2 && /expected/.test(e.message)));
  const json = parseDatasetText('[{"input":"x","expected":"y","variables":{"a":1}}]');
  assert.equal(json.rows[0].variables.a, 1);
  assert.ok(parseDatasetText('not,a,header\n1,2,3').errors[0].message.includes('input'));
  assert.equal(validateDataset([]).errors.length, 1);
  for (const s of SAMPLE_DATASETS) assert.equal(validateDataset(s.rows).errors.length, 0, s.id);
});

const PERSON = {
  type: 'object', required: ['name', 'age'], additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 2, pattern: '^[A-Z]' },
    age: { type: 'integer', minimum: 0, maximum: 130 },
    role: { enum: ['student', 'teacher'] },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
  },
};
test('schema validator: valid instance passes', () => {
  assert.equal(validateSchema({ name: 'Azan', age: 21, role: 'student', tags: ['cse'] }, PERSON).valid, true);
});
test('schema validator: required, additionalProperties, enum, bounds, pattern, items', () => {
  const cases = [
    [{ age: 21 }, /missing required property "name"/],
    [{ name: 'Azan', age: 21, extra: 1 }, /additional property/],
    [{ name: 'Azan', age: 21, role: 'admin' }, /must be one of/],
    [{ name: 'Azan', age: 200 }, />= 0|<= 130/],
    [{ name: 'Azan', age: -1 }, />= 0/],
    [{ name: 'azan', age: 21 }, /pattern/],
    [{ name: 'A', age: 21 }, /length/],
    [{ name: 'Azan', age: 21.5 }, /expected type integer/],
    [{ name: 'Azan', age: 21, tags: [1] }, /expected type string/],
    [{ name: 'Azan', age: 21, tags: [] }, /items/],
    ['not an object', /expected type object/],
  ];
  for (const [value, re] of cases) {
    const r = validateSchema(value, PERSON);
    assert.equal(r.valid, false, JSON.stringify(value));
    assert.ok(r.errors.some((e) => re.test(e.message)), `${JSON.stringify(value)} -> ${JSON.stringify(r.errors)}`);
  }
  // additionalProperties as a schema, type arrays, nested paths
  assert.equal(validateSchema({ a: 1 }, { type: 'object', additionalProperties: { type: 'integer' } }).valid, true);
  assert.equal(validateSchema({ a: 'x' }, { type: 'object', additionalProperties: { type: 'integer' } }).valid, false);
  assert.equal(validateSchema(null, { type: ['string', 'null'] }).valid, true);
});

test('graders: exact normalization, contains, regex, numeric, schema, judge', () => {
  assert.equal(normalize('  "Positive." '), 'positive');
  assert.equal(grade({ type: 'exact' }, { expected: 'positive' }, ' Positive.').pass, true);
  assert.equal(grade({ type: 'exact' }, { expected: 'positive' }, 'negative').pass, false);
  assert.equal(grade({ type: 'contains' }, { expected: 'Dhaka' }, 'He lives in Dhaka city').pass, true);
  assert.equal(grade({ type: 'regex', pattern: '^\\d{4}$' }, { expected: '' }, '2403').pass, true);
  assert.equal(grade({ type: 'regex', pattern: '([' }, { expected: '' }, 'x').pass, false);
  assert.equal(grade({ type: 'numeric', tolerance: 0.01 }, { expected: '42' }, 'The answer is 42.0 taka').pass, true);
  assert.equal(grade({ type: 'numeric', tolerance: 0.01 }, { expected: '42' }, '43').pass, false);
  const row = { expected: '', schema: PERSON };
  assert.equal(grade({ type: 'json-schema' }, row, '{"name":"Azan","age":21}').pass, true);
  const badJson = grade({ type: 'json-schema' }, row, 'Azan, 21');
  assert.equal(badJson.pass, false); assert.equal(badJson.schemaValid, false);
  const judge = grade({ type: 'judge', threshold: 0.5 }, { expected: 'the cat sat' }, 'the cat sat down');
  assert.equal(judge.pass, true);
  assert.match(judge.detail, /NOT a real LLM judge/);
});

test('word diff: same/add/remove segments', () => {
  const d = wordDiff('the quick brown fox', 'the quick red fox jumps');
  assert.deepEqual(d, [
    { type: 'same', text: 'the quick' },
    { type: 'remove', text: 'brown' },
    { type: 'add', text: 'red' },
    { type: 'same', text: 'fox' },
    { type: 'add', text: 'jumps' },
  ]);
  assert.deepEqual(wordDiff('', ''), []);
  assert.deepEqual(wordDiff('a b', 'a b'), [{ type: 'same', text: 'a b' }]);
});

const cell = (modelId, rowIndex, pass, extra = {}) => ({
  modelId, rowIndex, pass, score: pass ? 1 : 0, status: 'ok',
  latencyMs: 100, costUsd: 0.001, inputTokens: 10, outputTokens: 2,
  input: `in${rowIndex}`, expected: 'x', output: pass ? 'x' : 'y', ...extra,
});

test('aggregation: accuracy, latency, cost, schema rate', () => {
  const agg = aggregate([
    cell('m1', 0, true, { schemaValid: true }),
    cell('m1', 1, false, { schemaValid: false, latencyMs: 300 }),
    cell('m2', 0, true),
  ]);
  assert.equal(agg.m1.accuracy, 0.5);
  assert.equal(agg.m1.avgLatencyMs, 200);
  assert.equal(agg.m1.schemaValidRate, 0.5);
  assert.ok(Math.abs(agg.m1.totalCostUsd - 0.002) < 1e-12);
  assert.equal(agg.m2.schemaValidRate, null);
});

test('run comparison: improved/regressed/unchanged + aggregate deltas', () => {
  const a = { cells: [cell('m', 0, true), cell('m', 1, false), cell('m', 2, true), cell('m', 3, false)] };
  const b = { cells: [cell('m', 0, false), cell('m', 1, true), cell('m', 2, true), cell('m', 4, true)] };
  const cmp = compareRuns(a, b);
  assert.deepEqual(cmp.summary, { improved: 1, regressed: 1, unchanged: 1, added: 1, removed: 1 });
  assert.equal(cmp.rows.find((r) => r.rowIndex === 1).change, 'improved');
  assert.equal(cmp.rows.find((r) => r.rowIndex === 0).change, 'regressed');
  assert.ok(Math.abs(cmp.modelDeltas.m.accuracyDelta - 0.25) < 1e-12); // a: 2/4=0.5, b: 3/4=0.75
});
