-- Production persistence schema for llm-eval-playground run history.
-- The zero-dependency app stores runs as JSON under data/; this schema is
-- the documented Postgres path, verified against a real embedded Postgres
-- by verify/postgres/run-postgres.mjs (aggregates + comparison in SQL
-- checked against the JS implementation).
CREATE TABLE IF NOT EXISTS eval_runs (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  dataset_name  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL,
  finished_at   TIMESTAMPTZ,
  status        TEXT NOT NULL,
  template      TEXT NOT NULL,
  system_prompt TEXT NOT NULL DEFAULT '',
  grader        JSONB NOT NULL,
  models        JSONB NOT NULL,
  row_count     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_cells (
  run_id        TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  row_index     INTEGER NOT NULL,
  model_id      TEXT NOT NULL,
  input         TEXT NOT NULL,
  expected      TEXT NOT NULL,
  output        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL,
  pass          BOOLEAN NOT NULL,
  score         DOUBLE PRECISION NOT NULL,
  latency_ms    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd      DOUBLE PRECISION NOT NULL,
  schema_valid  BOOLEAN,
  grader_detail TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, row_index, model_id)
);
CREATE INDEX IF NOT EXISTS eval_cells_run_model ON eval_cells (run_id, model_id);
