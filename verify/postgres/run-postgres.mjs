// REAL Postgres verification: boot an embedded Postgres cluster
// (user-space binaries via embedded-postgres), apply schema.sql,
// persist two real eval runs produced by the app's runner, then check
// that SQL aggregates + SQL run-comparison match the JS implementation.
// Usage: cd verify && npm install && npm run verify:postgres
// Note: Postgres refuses to run as root; if invoked as root this script
// re-execs itself as the `nobody` user.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (process.getuid && process.getuid() === 0 && !process.env.VERIFY_PG_AS_NOBODY) {
  const dataDir = path.join(here, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  spawnSync('chown', ['-R', 'nobody:nogroup', dataDir, here], { stdio: 'ignore' });
  spawnSync('chmod', ['-R', 'a+rX', path.join(here, '..'), path.join(here, '..', '..', 'src')], { stdio: 'ignore' });
  spawnSync('chmod', ['a+r', path.join(here, '..', '..', 'package.json')], { stdio: 'ignore' });
  // Postgres refuses root; `nobody` needs traverse (a+x) on every ancestor.
  for (let d = here; d !== '/'; d = path.dirname(d)) spawnSync('chmod', ['a+x', d], { stdio: 'ignore' });
  spawnSync('chmod', ['a+x', path.join(here, '..', '..', 'src')], { stdio: 'ignore' });
  const r = spawnSync('su', ['nobody', '-s', '/bin/bash', '-c',
    `cd ${path.join(here, '..')} && HOME=/tmp VERIFY_PG_AS_NOBODY=1 node postgres/run-postgres.mjs`],
    { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

const require = createRequire(import.meta.url);
const { runEval } = require('../../src/runner.js');
const { aggregate, compareRuns } = require('../../src/aggregate.js');
const { SAMPLE_DATASETS } = require('../../src/datasets.js');
const EmbeddedPostgres = (await import('embedded-postgres')).default;
const pg = (await import('pg')).default;

const port = 55432;
const dataDir = path.join(here, 'data');
fs.rmSync(dataDir, { recursive: true, force: true });
const cluster = new EmbeddedPostgres({
  databaseDir: dataDir, user: 'postgres', password: 'verify-only', port, persistent: false,
  autoRehydrateSymlinks: true, // install was --ignore-scripts (see README verification notes)
});
console.log('Initialising embedded Postgres cluster...');
const t0 = Date.now();
await cluster.initialise();
await cluster.start();
await cluster.createDatabase('evals');
console.log(`Postgres up on :${port} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const client = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'verify-only', database: 'evals' });
await client.connect();
const version = (await client.query('SELECT version()')).rows[0].version;
console.log(version);
await client.query(fs.readFileSync(path.join(here, 'schema.sql'), 'utf8'));
console.log('schema.sql applied');

// Produce two runs with the app's real runner (mock models; the point
// here is persistence + SQL equivalence, model realism is verify:model).
const sample = SAMPLE_DATASETS.find((d) => d.id === 'sentiment-bn-en');
async function makeRun(id, template) {
  const { cells, status } = await runEval({
    rows: sample.rows, template, grader: { type: 'exact' },
    modelConfigs: [{ id: 'mock-smart', delayMs: 0 }, { id: 'mock-fast', delayMs: 0 }],
    concurrency: 4,
  });
  return {
    id, name: id, datasetName: sample.name, createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(), status, template, systemPrompt: '',
    grader: { type: 'exact' }, models: [{ id: 'mock-smart' }, { id: 'mock-fast' }],
    rowCount: sample.rows.length, cells,
  };
}
const runA = await makeRun('verify-run-a', sample.suggestedTemplate);
const runB = await makeRun('verify-run-b', 'Say hello.\nText: {{input}}'); // broken prompt

for (const run of [runA, runB]) {
  await client.query(
    `INSERT INTO eval_runs (id,name,dataset_name,created_at,finished_at,status,template,system_prompt,grader,models,row_count)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [run.id, run.name, run.datasetName, run.createdAt, run.finishedAt, run.status,
     run.template, run.systemPrompt, JSON.stringify(run.grader), JSON.stringify(run.models), run.rowCount]);
  for (const c of run.cells) {
    await client.query(
      `INSERT INTO eval_cells (run_id,row_index,model_id,input,expected,output,status,pass,score,latency_ms,attempts,input_tokens,output_tokens,cost_usd,schema_valid,grader_detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [run.id, c.rowIndex, c.modelId, c.input, c.expected, c.output, c.status, c.pass, c.score,
       c.latencyMs, c.attempts, c.inputTokens, c.outputTokens, c.costUsd,
       c.schemaValid ?? null, c.graderDetail]);
  }
}
console.log(`Inserted ${runA.cells.length + runB.cells.length} cells across 2 runs`);

// SQL aggregates vs JS aggregates.
const sqlAgg = (await client.query(`
  SELECT run_id, model_id, COUNT(*)::int AS cells,
         SUM(CASE WHEN pass THEN 1 ELSE 0 END)::int AS passed,
         AVG(CASE WHEN pass THEN 1.0 ELSE 0 END) AS accuracy,
         AVG(latency_ms) AS avg_latency_ms, SUM(cost_usd) AS total_cost_usd
  FROM eval_cells WHERE status <> 'cancelled'
  GROUP BY run_id, model_id ORDER BY run_id, model_id`)).rows;
let ok = true;
for (const row of sqlAgg) {
  const run = row.run_id === runA.id ? runA : runB;
  const js = aggregate(run.cells)[row.model_id];
  const match = row.cells === js.cells && row.passed === js.passed
    && Math.abs(Number(row.accuracy) - js.accuracy) < 1e-9
    && Math.abs(Number(row.total_cost_usd) - js.totalCostUsd) < 1e-12;
  console.log(`${row.run_id} ${row.model_id}: SQL acc=${Number(row.accuracy).toFixed(3)} JS acc=${js.accuracy.toFixed(3)} passed=${row.passed}/${row.cells} match=${match}`);
  ok = ok && match;
}

// SQL comparison (improved/regressed/unchanged) vs JS compareRuns.
const sqlCmp = (await client.query(`
  SELECT
    SUM(CASE WHEN NOT a.pass AND b.pass THEN 1 ELSE 0 END)::int AS improved,
    SUM(CASE WHEN a.pass AND NOT b.pass THEN 1 ELSE 0 END)::int AS regressed,
    SUM(CASE WHEN a.pass = b.pass THEN 1 ELSE 0 END)::int AS unchanged
  FROM eval_cells a JOIN eval_cells b
    ON a.row_index = b.row_index AND a.model_id = b.model_id
  WHERE a.run_id = $1 AND b.run_id = $2`, [runA.id, runB.id])).rows[0];
const jsCmp = compareRuns(runA, runB).summary;
console.log('SQL compare:', sqlCmp, 'JS compare:', jsCmp);
ok = ok && sqlCmp.improved === jsCmp.improved && sqlCmp.regressed === jsCmp.regressed && sqlCmp.unchanged === jsCmp.unchanged;

const results = { version, sqlAggregates: sqlAgg, sqlComparison: sqlCmp, jsComparison: jsCmp, match: ok, verifiedAt: new Date().toISOString() };
try { fs.writeFileSync(path.join(here, 'results.json'), JSON.stringify(results, null, 2)); }
catch { fs.writeFileSync('/tmp/pg-results.json', JSON.stringify(results, null, 2)); console.log('(results written to /tmp/pg-results.json — data dir owned by nobody)'); }
await client.end();
await cluster.stop();
console.log(ok ? 'POSTGRES VERIFICATION PASSED: SQL == JS' : 'MISMATCH!');
process.exit(ok ? 0 : 1);
