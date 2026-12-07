# data/

Generated data for the CoinGecko data layer. Raw CoinGecko responses and snapshots stay local (gitignored). Committed files are derived aggregates; see the README's Data policy.

| Path | What | Committed |
|---|---|---|
| `cache/` | HTTP response cache, one JSON file per request URL (sha1 name, `{url, fetchedAt, body}`). The API key is sent as a header and never stored. | No (gitignored) |
| `probe/` | Raw samples and `summary.json` from `scripts/probe.ts`. Optional `known-pools.txt` for probe section c. | No (gitignored) |
| `snapshots/<date>.json[.gz]` | `PoolRecord[]` (see `src/lib/types.ts`), ascending by `createdAt`. Raw CoinGecko data. | No (gitignored; not redistributed) |
| `snapshots/<date>.manifest.json` | Counts, discovery windows, error summary, and HTTP and cache stats for that snapshot. | Yes, with its snapshot |
| `models/` | Trained model, evaluation report, backtest story, its statistics and the Risk Card's sizing table (`scripts/train.ts`, `scripts/graveyard-story.ts`, `scripts/stats.ts`, `scripts/sizing.ts`). Derived aggregates only. | Yes |
| `precomputed/` | Dataset metadata and the backtest grid served when no raw snapshot is present (`scripts/precompute.ts`). Derived aggregates only. | Yes |
| `seeds/solana-pools.txt` | Hand-curated pool addresses, one per line, `#` comments allowed. Used by `build-dataset.ts --source=seeds`. Add only verified addresses. | Yes (create it when needed) |

## Commands

```sh
npx tsx scripts/probe.ts                                   # Day-1 spike, writes data/probe/
npx tsx scripts/build-dataset.ts --n=200 --source=megafilter
npx tsx scripts/build-dataset.ts --n=50 --source=seeds --seeds=data/seeds/solana-pools.txt
```

Both need `COINGECKO_API_KEY` in the environment or `.env.local`. Run them from the repo root, because the cache and output paths are relative to the working directory.

## Resumability

Every response is cached in `data/cache/` with a TTL (12h for the dataset build, 6h for the probe). Re-running a build after an interruption replays finished requests from disk and makes only new calls. The snapshot file is written once, at the end, so an interrupted run leaves no partial snapshot. Delete `data/cache/` to force fresh data.

## Cache TTL and freshness

Cached responses can be up to the TTL old. Build a snapshot with a fresh cache, or pass `--date` to label the run correctly. Historical OHLCV is stable once a day has closed. Megafilter and trending results change constantly, so treat their cached copies as one snapshot's view, not as live data.

## Survivorship

A dataset built only from live discovery (megafilter, trending, new pools) under-represents pools that have already vanished. The manifest's `source` and `windows` fields record how each snapshot was built. Do not compare backtests across snapshots with different discovery sources without accounting for this.
