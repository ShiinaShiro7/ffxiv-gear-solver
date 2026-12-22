# Vendored optimizer engine

These files are vendored from [don-fon/ffxiv-gearing](https://github.com/don-fon/ffxiv-gearing),
licensed under the MIT license (see LICENSE.txt in this directory).

- `optimizer.ts` — search pipeline: speed partitioning, frontier DP, meld enumeration, tree building
- `optimizerWasm.ts` — WASM ABI glue
- `optimizerPool.ts` — multi-worker partition orchestration with incumbent sharing
- `optimizerSearch.wasm` — branch-and-bound search engine (compiled from C; source in upstream repo)
- `statFormulas.ts` — tenacity mitigation formula

Local modifications: import specifiers carry explicit `.ts` extensions to match this
project's module resolution. No functional changes.