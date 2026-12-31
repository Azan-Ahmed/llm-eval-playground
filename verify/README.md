# Alternative verification harness

The main app is zero-dependency and its tests use deterministic mock
models + a local HTTP stub for the OpenAI-compatible adapter. That leaves
two honest gaps: (1) no *real* model was ever evaluated, and (2) run
persistence is JSON files, not the documented Postgres path.

This harness closes both with real, local alternatives — no accounts,
no hosted services, no API keys:

```bash
cd verify
npm install --ignore-scripts   # transformers.js + embedded-postgres + pg (harness only)
npm rebuild @embedded-postgres/linux-x64   # local symlink script for the PG binaries
# (Plain `npm install` also works where postinstall downloads are allowed;
#  in the original build environment onnxruntime-node's postinstall fetch
#  from nuget.org was blocked by a download-approval gate, hence
#  --ignore-scripts. transformers.js still imports and runs — see results.)
npm run verify:model   # real Qwen2.5-0.5B-Instruct (q4, CPU) behind an
                       # OpenAI-compatible shim; real evals through the
                       # app's adapter + streaming TTFT/TPS measurement
npm run verify:postgres # real embedded Postgres; schema.sql applied,
                       # runs persisted, SQL aggregates/comparison
                       # checked against the JS implementation
```

Measured results are written to `local-model/results.json` and
`postgres/results.json` and summarised in the main README's
verification section. Model weights and `node_modules` are gitignored;
nothing here is needed to run the app itself.
