# llm-eval-playground

[![CI](https://github.com/Azan-Ahmed/llm-eval-playground/actions/workflows/ci.yml/badge.svg)](https://github.com/Azan-Ahmed/llm-eval-playground/actions/workflows/ci.yml)

**Live demo:** https://llm-eval-playground.onrender.com _(free tier — first load may take ~50s to wake)_

A local-first **LLM evaluation lab bench**: datasets × prompt templates ×
models, graded cell by cell with live progress — then compared
**run against run** to catch regressions when you change a prompt or swap
a model.

Built by **Tafsirul Ahmed Azan** (RUET CSE) as a portfolio project.
Zero dependencies: plain Node.js (`http`, `node:test`) + vanilla
HTML/CSS/JS. No `npm install`, no build step, no database.

> **Honesty box.** The four built-in `mock-*` models are deterministic
> *simulations* (seeded heuristics), not LLMs — they exist so the whole
> pipeline demos and tests offline. Real models plug in through the
> OpenAI-compatible adapter. Token counts are estimates unless the
> provider returns usage; cost is an estimate from a configurable price
> table; the built-in "judge" is a labelled token-overlap heuristic, not
> a real LLM judge. See [Limitations](#honest-limitations).

![Completed run: per-model aggregates and graded cells on the Bangla+English sentiment sample (mock models)](docs/screenshot.png)

## Quickstart

```bash
node src/server.js          # or: npm start
# open http://localhost:4173
npm test                    # 20 tests, node:test, no network needed
```

Requires Node ≥ 18 (developed on Node 24). Pick a sample dataset, keep
the suggested template/grader, tick a few mock models, and press
**Run evaluation**. Then edit the template wording, run again, and use
section 05 to compare the two runs.

### Real models (optional)

Any OpenAI-compatible endpoint works (OpenAI, Groq, OpenRouter, Ollama,
vLLM, …). Either fill in the UI config (key is used for that run only and
stripped before anything is saved), or use the environment:

```bash
OPENAI_BASE_URL=https://api.openai.com/v1 \
OPENAI_MODEL=gpt-4o-mini \
OPENAI_API_KEY=sk-... \
node src/server.js
```

See `.env.example`. Keys are never written to disk or logged by this app
(there is a test that proves it).

## What it does

- **Datasets** — upload/paste CSV or JSON. The CSV parser is implemented
  in-repo (quoted fields, embedded commas/newlines, escaped quotes,
  CRLF). Columns: `input`, `expected`, optional per-row `schema` (JSON),
  optional `variables` (JSON); extra CSV columns become template
  variables. Validation reports row-level errors. Three built-in samples:
  Bangla+English sentiment classification, JSON person extraction (with
  per-row schemas), and math word problems.
- **Prompt templates** — `{{variable}}` substitution with live preview,
  missing-variable warnings, and an optional system prompt.
- **Models** — multiple configs per run:
  - `mock-fast` — terse, deterministically wrong on ~30% of prompts
  - `mock-smart` — heuristic solver, accurate on the bundled samples
  - `mock-json` — always replies with JSON
  - `mock-flaky` — seeded first-attempt 429s and slow responses, to
    exercise retries/timeouts; succeeds on retry
  - `openai-compatible` — real adapter (`POST {baseUrl}/chat/completions`)
- **Runner** — bounded-concurrency worker pool (configurable), retries
  with exponential backoff + jitter, HTTP 429 handling that honours
  `Retry-After`, per-request timeout, cancellation, and live per-cell
  progress over **Server-Sent Events**.
- **Graders** — normalized exact match, contains, regex, numeric
  tolerance, **JSON-schema validity** (a real subset validator written
  in-repo: `type`, `required`, `properties`, `items`, `enum`, `const`,
  `minimum`/`maximum`, exclusive bounds, `minLength`/`maxLength`,
  `pattern`, `additionalProperties`, item/property counts), and a
  mock judge heuristic. Per cell: output, latency, token estimate, cost
  estimate (configurable price table in `src/models.js`), pass/fail,
  and grader detail.
- **Results** — per-model aggregates (accuracy, avg latency, total
  estimated cost, schema-valid rate), a word-level **diff view**
  (expected vs actual, LCS diff implemented in-repo), CSV/JSON export.
- **Run history + comparison (headline feature)** — runs persist as JSON
  under `data/` (gitignored). Compare any two runs cell by cell:
  improved / regressed / unchanged / added / removed, plus aggregate
  accuracy/latency/cost deltas. This is the regression-testing workflow
  for prompt changes.

## Architecture

```mermaid
flowchart LR
  UI["Browser UI<br/>vanilla HTML/CSS/JS<br/>(XSS-safe DOM rendering)"]
  API["Node http server<br/>src/server.js<br/>REST + SSE"]
  DS["Dataset parse/validate<br/>src/datasets.js + csv.js"]
  RUN["Eval runner<br/>src/runner.js<br/>worker pool · retries · timeout · cancel"]
  MOD["Model adapters<br/>src/models.js<br/>4 deterministic mocks +<br/>OpenAI-compatible fetch"]
  GR["Graders<br/>src/graders.js + schema.js"]
  AGG["Aggregate + compare<br/>src/aggregate.js"]
  DISK[("data/runs/*.json<br/>gitignored history")]
  UI -->|"POST /api/runs"| API
  API --> DS --> RUN
  RUN --> MOD
  RUN --> GR
  RUN -->|"SSE cell events"| UI
  API --> AGG
  API --> DISK
```

### Why zero dependencies?

The build environment had Node 24 but no Docker/Postgres/Redis, so the
usual Next.js + Postgres + Prisma + queue-worker stack was deliberately
substituted with built-in `http`, an in-process worker pool, SSE, and
JSON-file persistence. Everything that stack would normally provide
(routing, CSV parsing, schema validation, diffing, concurrency control)
is implemented and tested in-repo instead — which is arguably the more
interesting portfolio artifact. `docker-compose.yml` documents the
production scale-out path (app container now; Postgres/Redis sketched
for shared history + a real job queue) and is labelled as not run in the
build environment.

## API sketch

| Route | Purpose |
|---|---|
| `GET /api/models`, `GET /api/datasets` | Catalog + sample datasets |
| `POST /api/datasets/parse` | Validate pasted CSV/JSON, row-level errors |
| `POST /api/preview` | Render template for a row |
| `POST /api/runs` | Start a run (`sampleId` \| `datasetText` \| `rows`) |
| `GET /api/runs/:id/events` | SSE: `started` / `cell` / `done` events |
| `POST /api/runs/:id/cancel` | Cancel a running eval |
| `GET /api/runs`, `GET /api/runs/:id` | History + full run record |
| `GET /api/runs/:id/export?format=csv\|json` | Export |
| `GET /api/compare?a=<id>&b=<id>` | Run-vs-run regression comparison |
| `POST /api/diff` | Word-level diff |

## Tests

`npm test` — 20 tests, all offline:

- CSV parser (quotes, embedded newlines, CRLF, round-trip), template
  rendering, dataset validation with row errors
- JSON-schema validator: valid + 11 invalid cases across keywords
- Every grader, word diff, aggregation, comparison delta logic
- Concurrency limit respected (measured in-flight count), retry/backoff
  with `Retry-After` precedence, timeout, cancellation, mock-flaky
  recovery
- End-to-end HTTP + SSE eval run on an ephemeral port; OpenAI-compatible
  adapter against a local stub server (auth header, 429 retry, usage
  parsing, **key never persisted**)

## Verification (real local alternatives, measured 2026-12-31)

No hosted account was available in the build environment, so both
external dependencies were verified against **real local alternatives**
via the `verify/` harness (separate `package.json`; the app itself stays
zero-dependency). Full numbers: `verify/local-model/results.json`,
`verify/postgres/results.json`.

**Real local model as eval target** — `onnx-community/Qwen2.5-0.5B-Instruct`,
q4, CPU via transformers.js, behind a tiny OpenAI-compatible shim
(`verify/local-model/shim.mjs`), evaluated through this app's own adapter
and HTTP/SSE API:

| Measurement | Result |
|---|---|
| Weights cache / RSS | 756 MiB / ~1.6–1.8 GiB |
| First load (incl. ~11 min download at ~1 MB/s) | 678 s |
| Streaming TTFT / throughput | 1,005 ms / 3.72 tokens/s (48 tokens) |
| Sentiment (8 rows, exact) | **5/8 = 62.5%**, avg latency 1,511 ms/cell (mock-smart: 8/8) |
| JSON extraction (4 rows, schema) | **4/4 schema-valid**, avg latency 8,490 ms/cell |
| Prompt v2 (stricter wording) re-run | 6/8 = 75%; comparison: **1 improved, 0 regressed**, accuracy Δ +12.5 pts |

The failures are instructive, not hidden: the 0.5B model labelled both
Bangla sentiment rows "Neutral" and a neutral English row "Positive" —
exactly the kind of regression signal this tool exists to surface, and
the stricter prompt genuinely fixed one cell. Token counts above are
real tokenizer counts from the shim's `usage`; cost was configured as
$0/1k (local inference marginal cost), stated explicitly rather than
invented. Remaining gap vs hosted models: a 0.5B q4 CPU model is far
weaker and slower (3.7 tok/s) than hosted frontier models, and hosted
providers differ in rate limits, usage reporting, and error shapes —
the adapter's 429/`Retry-After`/usage handling is covered against a
stub in tests, but not against a live hosted endpoint.

**Real Postgres** — embedded Postgres **17.12** (user-space binaries via
`embedded-postgres`), `verify/postgres/schema.sql` applied, two runs
(32 cells) persisted, aggregates and run-comparison computed in SQL and
checked **exactly equal** to the JS implementation (accuracies
0.5/1.0/0.0/0.0; comparison improved 0, regressed 12, unchanged 4).
Postgres refuses to run as root, so the harness re-execs as `nobody`.

Install note: plain `npm install` in `verify/` was blocked in the build
environment because onnxruntime-node's postinstall downloads from
nuget.org behind a download-approval gate; `npm install
--ignore-scripts` + `npm rebuild @embedded-postgres/linux-x64` worked
and transformers.js ran correctly. See `verify/README.md`.

## Honest limitations

- **Mock models are simulations.** They use small heuristics (sentiment
  keywords incl. Bangla, person extraction, simple arithmetic) so the
  bundled samples produce meaningful contrast. On arbitrary prompts they
  answer "I don't know". They are for demoing/testing the pipeline, not
  for measuring real model quality.
- **Cost is an estimate** from the price table in `src/models.js`
  (override per config with `inputPer1k`/`outputPer1k`); token counts
  are ~4-chars/token estimates unless the provider returns `usage`.
- **The judge is a heuristic** (token-overlap F1), clearly labelled in
  the UI and grader detail. A real LLM judge needs a rubric prompt,
  bias controls, and calibration against human labels — see
  `docs/RESEARCH.md`. The adapter path for it is the same
  OpenAI-compatible config.
- **Schema validator is a subset** (no `$ref`, `allOf`/`anyOf`/`oneOf`,
  `format`). Unsupported keywords are ignored, never silently treated as
  passing a supported check.
- **Single-process, single-user.** Runs live in memory + JSON files;
  datasets are capped at 500 rows and request bodies at 2 MB. No auth —
  don't expose it to the internet as-is, especially with a real API key
  configured.
- The UI was verified via HTTP tests, not a real browser session.

## Roadmap

- Real LLM-judge grader (rubric prompt via the adapter, structured
  verdicts, calibration report against human labels)
- Full JSON Schema via a dedicated validator behind the same interface
- Dataset versioning + golden-set regression gate (fail CI on regressions)
- Postgres/Redis scale-out per `docker-compose.yml`; multi-user auth
- Per-row grader overrides and weighted multi-grader scoring
- Charts for accuracy/latency/cost across run history

## License

MIT
