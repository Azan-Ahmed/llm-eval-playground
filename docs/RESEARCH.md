# Research notes

Sources consulted while designing the graders and adapters (accessed
2026-12-31). Claims in the README that depend on these are phrased
conservatively; the mock judge's limitations are stated wherever it appears.

## Evaluation methodology

- Layered grading — deterministic checks first (exact match, schema,
  numeric tolerance), then reference-based metrics, then LLM-as-judge with
  a rubric, then human review — is the commonly recommended stack, with
  versioned "golden" datasets run as regression evals on every prompt or
  model change. This app implements the deterministic layer plus
  regression comparison, and documents the judge layer rather than faking it:
  - https://sdetrole.com/practice/interview-questions/ai-in-testing/llm-evaluation-methods
  - https://n4n.ai/blog/when-to-use-llm-as-a-judge-instead-of-exact-match-scoring/
- Exact match should be normalized (case, whitespace, trailing
  punctuation) for label-style tasks, and it undercounts semantically
  correct paraphrases — hence the contains/regex/numeric/schema/judge
  alternatives here:
  - https://stepwiseml.com/evaluating-llms/3
- LLM-as-judge has documented biases (position, length/verbosity,
  self-preference) and needs calibration against human labels before its
  scores are trusted. That is why this repo's built-in "judge" is a
  clearly-labelled token-overlap heuristic, and a real judge is an
  adapter + rubric prompt you configure, not a hidden default:
  - https://www.mnsai.io/learn/09-evaluation/apply/llm_as_judge

## JSON Schema

- The validator implements the practical keyword subset (`type`,
  `required`, `properties`, `additionalProperties`, `items`, `enum`,
  `const`, `minimum`/`maximum`, `exclusiveMinimum`/`exclusiveMaximum`,
  `minLength`/`maxLength`, `pattern`, `minItems`/`maxItems`,
  `minProperties`/`maxProperties`). `additionalProperties` defaults to
  permissive in the spec, so closed schemas must set it to `false`
  explicitly; `required` means key presence, not non-empty:
  - https://brewcoder.com/blog/json-schema-explained
  - https://dev.to/akaranjkar08/json-schema-explained-validate-json-by-example-1kpg
  - https://www.jsonyard.com/blog/json-schema-quickstart
- Not implemented (documented limitation): `$ref`, `allOf`/`anyOf`/`oneOf`,
  `format` assertions, `patternProperties`, `unevaluatedProperties`.
  For full draft 2020-12 validation, swap in a dedicated validator
  (e.g. Ajv) behind the same `validateSchema` interface.

## OpenAI-compatible APIs

- `POST {baseUrl}/chat/completions` with a bearer key and
  `{model, messages, temperature}` is the de-facto portable contract
  across OpenAI and compatible providers/self-hosted runtimes; swapping
  providers is a base-URL + key + model-name change:
  - https://openllm.wavise.com/blog/openai-compatible-chat-completions-reference
  - https://inferenceacademy.com/learn/serving/openai-compatible-api
  - https://supersmart.ai/blog/openai-compatible-api-explained
- The adapter therefore takes base URL + model + key from per-run UI
  config or `OPENAI_BASE_URL` / `OPENAI_MODEL` / `OPENAI_API_KEY`, honours
  `Retry-After` on HTTP 429, and uses provider `usage` token counts when
  returned (falling back to a labelled ~4-chars/token estimate).

## Alternative verification (measured 2026-12-31)

- Real local model: `onnx-community/Qwen2.5-0.5B-Instruct` q4 via
  transformers.js (dtype selection per the transformers.js docs:
  https://huggingface.co/docs/transformers.js/v3.8.1/guides/dtypes),
  behind an OpenAI-compatible shim, evaluated through the app's adapter.
  Sentiment 5/8, JSON extraction 4/4 schema-valid, streaming TTFT
  1,005 ms at 3.72 tok/s on shared CPU; prompt-change comparison showed
  1 improved / 0 regressed. Full data: `verify/local-model/results.json`.
  Gap: 0.5B q4 CPU quality/speed and provider-specific behaviours
  (rate limits, error shapes) do not transfer to hosted models.
- Real Postgres: embedded Postgres 17.12 via `embedded-postgres`
  (https://npm.io/package/embedded-postgres); schema in
  `verify/postgres/schema.sql`; SQL aggregates/comparison verified equal
  to the JS implementation. Data: `verify/postgres/results.json`.
- Blocked attempt, documented: `npm install` with postinstall scripts
  stalled on a download-approval gate for nuget.org (onnxruntime-node's
  binary fetch). `--ignore-scripts` install worked; transformers.js
  imported and ran, and the Postgres binaries needed only their local
  symlink script (`npm rebuild @embedded-postgres/linux-x64`).
