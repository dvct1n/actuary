# CoinGecko onchain endpoints for Solana (reference)

Base: `https://pro-api.coingecko.com/api/v3`. Auth: header `x-cg-pro-api-key: <COINGECKO_API_KEY>` (the query-param form `x_cg_pro_api_key` also works; we never use it, so the key stays out of URLs and cache files).
Network id for Solana: `solana` (confirm with `GET /onchain/networks`).

Sources were read from docs.coingecko.com pages (WebFetch, 2026-12). Pages marked **UNVERIFIED** could not be fetched. Their paths come from search snippets or memory and must be checked before use.

## Headline: can we reach dead pools?

**Not determined from docs.** The megafilter reference lists no inactive, dead, or delisted filter, and no parameter controls such pools. The docs do not say whether they are included or excluded. The Day-1 probe (`scripts/probe.ts`) is the test. Run it before relying on either outcome.

What the docs do establish:

- Megafilter does accept the filters needed to target dead pools: `reserve_in_usd_max`, `pool_created_hour_min` / `pool_created_hour_max`, `h24_volume_usd_max`. It has **no ascending age sort**. The only pool-creation sort is `pool_created_at_desc`, so old pools must be reached by age-window buckets.
- Token-level discovery does have an inactive flag. `include_inactive_source=true` ("include tokens from inactive pools using the most recent swap") appears on `GET /onchain/tokens/multi` and on the simple token price endpoint. Each token exposes `last_trade_timestamp`. This is the documented route to inactive tokens; it is token-level, not pool-level.
- Pool OHLCV can reach back to Sept 2021 on Analyst and above (Basic is limited to 6 months). It can therefore cover a pool's full life if the pool is indexed.

## Plan requirements and rate limits

- Megafilter, new-pool paging beyond page 10, pool multi lookup (50 addresses), top_holders, simple price (100 addresses), pool trades with `trading_period` / `cursor` / `per_page`, and category pools: **Analyst plan and above**. Megafilter is described as an exclusive paid endpoint.
- Rate limits: the docs page lists **Demo: 100 calls/min**. Paid-plan per-minute and monthly credit figures are not on the docs pages; they are on the pricing page and the `/key` endpoint. Not verified: Analyst's per-minute ceiling.
- 429 guidance: reduce frequency or upgrade. No retry timing is documented. No rate-limit response headers are documented. Failed calls count toward quota.
- Our client defaults to 30 req/min (`COINGECKO_MAX_RPM` overrides), with exponential backoff (1s, 2s, 4s ... 60s cap, honours `Retry-After`) and up to 5 retries on 429, 5xx, and network errors.
- Plan checks: the docs state the plan requirement per endpoint but not the error code a Basic key receives. Expect a 4xx (likely 403). The client surfaces the status and body and does not retry 4xx, so a plan mismatch fails loudly.

## 1. Pool discovery

### 1a. Megafilter (primary discovery)

`GET /onchain/pools/megafilter`. Source: https://docs.coingecko.com/reference/pools-megafilter

- 20 pools per page. Paging: `page` (1-based). No per-page parameter. No documented page cap; our crawler caps pages itself.
- Network and DEX: `networks` (comma list), `dexes` (only valid with a single network). Solana DEX ids are not listed in the docs. Examples used in the pool mapping (`raydium`, `pump-fun`) are assumptions. Confirm the real list via `GET /onchain/networks/solana/dexes`.
- Quote token: `quote_token_addresses` (up to 50), `quote_token_preset=rwa_stock`. The `rwa_stock` preset returns pools whose quote token is a tokenized stock (examples cited in the docs: `TSLAx`). Changelog dated 2026-10-19.
- Ranges (`_min` / `_max`): `reserve_in_usd`, `fdv_usd`, `h24_volume_usd`, `pool_created_hour` (pool age in hours), `tx_count` (with `tx_count_duration`), `buys`, `sells`, `price_change_percentage`, `buy_tax_percentage`, `sell_tax_percentage`, `holder_count`, `top_10_holders_percentage`.
- Duration params accept `5m`, `1h`, `6h`, `24h` (default `24h`).
- `sort`: `m5_trending`, `h1_trending`, `h6_trending` (default), `h24_trending`, `h24_tx_count_desc|asc`, `h24_volume_usd_desc|asc`, `*_price_change_percentage_*`, `fdv_usd_*`, `reserve_in_usd_asc|desc`, `price_asc|desc`, `pool_created_at_desc`. **There is no ascending pool-age sort.**
- Safety: `checks` = `no_honeypot` (not supported on Solana), `good_gt_score` (GT score >= 75), `on_coingecko`, `has_social`. `include_unknown_honeypot_tokens`.
- `include=base_token,quote_token,dex,network` adds `included[]`.
- Response: `data[]` of pools. `attributes`: `address`, `name`, `pool_created_at`, `reserve_in_usd`, `fdv_usd`, `market_cap_usd` (null if unverified), `volume_usd{m5..h24}`, `transactions{...}{buys,sells,buyers,sellers}`, `price_change_percentage{...}`, `base_token_price_usd`, `quote_token_price_usd`, sentiment fields, `community_sus_report`. `relationships`: `base_token`, `quote_token`, `dex`, `network` as `{id,type}`. IDs look like `solana_<mint>`.
- **Holder filters are being removed.** The changelog (2026-11-17) says the holder-count and top-10 filters stop working for tokens on 16 networks from 2026-12-01. Whether Solana is among them is not stated. Do not rely on holder filters for discovery.
- **Inactive pools: not documented.** See the headline above.

### 1b. New pools (live feed, 48h window only)

`GET /onchain/networks/{network}/new_pools` with `include`, `page`, `include_gt_community_data`. Covers pools created within the last 48 hours. Up to 20 per page. Paging past page 10 needs Analyst. Source: https://docs.coingecko.com/reference/latest-pools-network

Use it for forward harvesting: snapshot it on every run to catch pools as they are born.

### 1c. Trending pools

`GET /onchain/networks/{network}/trending_pools` with `duration` (`5m|1h|6h|24h`, default `24h`), `include`, `page`, `include_gt_community_data`. 20 per page. Trending rank uses user engagement, volume, transactions, and security checks. Source: https://docs.coingecko.com/reference/trending-pools-network

### 1d. Top pools by network

`GET /onchain/networks/{network}/pools` with `sort` (`h24_tx_count_desc` default, `h24_volume_usd_desc`), `include`, `page`. No reserve or dex filters. Source: https://docs.coingecko.com/reference/top-pools-network

### 1e. Pool by address and multi

- Single: `GET /onchain/networks/{network}/pools/{pool_address}` with `include`.
- Multi: `GET /onchain/networks/{network}/pools/multi/{addresses}`, comma-separated, **max 50** (Analyst+). Addresses not on GeckoTerminal are silently dropped. Params: `include`, `include_volume_breakdown`, `include_composition`. Returns `locked_liquidity_percentage` (updated daily) and `launchpad_details` for bonding-curve pools. Source: https://docs.coingecko.com/reference/pools-addresses

### 1f. Category pools

`GET /onchain/categories/{category_id}/pools`, sort includes `pool_created_at_desc`. Example category: `pump-fun`. Pump.fun and launchpad pools are covered here. No RWA or tokenized-stock category was confirmed. Source: https://docs.coingecko.com/reference/pools-category

### 1g. Token-level inactive discovery (fallback)

- `GET /onchain/tokens/multi` with `include_inactive_source=true`: tokens whose pools are inactive, priced from the most recent swap. Response includes `last_trade_timestamp`. Path shape **partly UNVERIFIED** (the page was read through the llms-full index only). Source: https://docs.coingecko.com/reference/tokens-data-contract-addresses-multi
- Simple token price (`include_inactive_source` also present): see section 3.
- Token pools: `GET /onchain/networks/{network}/tokens/{address}/pools` (listed in the defi analytics overview, **UNVERIFIED**, not fetched).

## 2. Candles

### 2a. Pool OHLCV (full history)

`GET /onchain/networks/{network}/pools/{pool_address}/ohlcv/{timeframe}`

- `timeframe`: `day`, `hour`, `minute`, `second`.
- `aggregate`: day `1`; hour `1|4|12`; minute `1|5|15`; second `1|15|30`. Default `1`.
- `before_timestamp`: unix seconds. Returns candles up to and including the one containing this time. Page backwards with `oldest_t - 1`.
- `limit`: max **1000**, default 100.
- `currency`: `usd` (default) or `token`. `token`: `base` (default), `quote`, or an address. Use it to invert a chart.
- `include_empty_intervals`: default false. When true, empty intervals carry the previous close with volume 0.
- Each call covers **at most 6 months**. Basic plan: past 6 months only. Analyst and above: Sept 2021 onward, "depending on when the pool started being tracked".
- Response: `data.attributes.ohlcv_list` = rows `[t, o, h, l, c, v]` (unix sec, numbers). Order is **newest first** (verified from the example response: first t = 1779926400, last = 1779840000). `meta.base` and `meta.quote` carry token metadata.
- Source: https://docs.coingecko.com/reference/pool-ohlcv-contract-address

`src/lib/coingecko/client.ts` `getPoolOhlcv` pages backwards until no candles arrive, the call stops making progress, `fromTs` is reached, or `maxPages` (default 60) is hit.

Other OHLCV endpoints (token OHLCV, top-pool-by-token) exist per the overview page, but were not needed and were not verified.

### 2b. Pool trades

`GET /onchain/networks/{network}/pools/{pool_address}/trades`

- Without Analyst parameters: last **300** trades from the past 24h.
- Analyst+: `trading_period` (`1d|7d|30d`), `cursor` (paging; `meta.next_cursor` is null on the last page), `per_page` (1-300).
- Also: `token` (`base|quote`), `trade_volume_in_usd_greater_than`, `include_anomalous` (default false).
- Fields: `block_timestamp`, `tx_hash`, `tx_from_address`, `from_token_amount`, `to_token_amount`, `price_from_in_usd`, `price_to_in_usd`, `kind` (`buy|sell`), `volume_in_usd`, `from/to_token_address`, `is_anomalous`.
- No documented absolute date-range parameter on this path. Range queries are a separate Analyst endpoint (`trades within time range`), **UNVERIFIED**.
- Source: https://docs.coingecko.com/reference/pool-trades-contract-address

### 2c. Wallet and token trades

Pages named `wallet-trades` and `token-trades-contract-address` exist per search results. **UNVERIFIED** (not fetched).

## 3. Prices

`GET /onchain/simple/networks/{network}/token_price/{addresses}`

- Up to **100** addresses (Analyst+).
- Query: `include_market_cap`, `include_24hr_vol`, `include_24hr_price_change`, `include_total_reserve_in_usd`, `mcap_fdv_fallback`, `include_inactive_source`. Defaults are false. The docs do not map each flag to its attribute in the text we could read.
- Response: `data.attributes.token_prices` keyed by address, string values. Optional maps: `market_cap_usd`, `h24_volume_usd`, `total_reserve_in_usd`, `last_trade_timestamp`.
- Source: https://docs.coingecko.com/reference/onchain-simple-price (fetched via search index; the path is confirmed by the docs overview page).

## 4. Security and holders

### 4a. Token info (security)

`GET /onchain/networks/{network}/tokens/{address}/info`. Source: https://docs.coingecko.com/reference/token-info-contract-address

- Security: `gt_score` (number), `gt_score_details{pool,transaction,creation,info,holders}`, `gt_verified` (bool), `mint_authority` and `freeze_authority` (string such as `"no"`, or null), `is_honeypot` (bool or `"unknown"`), `is_nsfw`.
- Holders (Beta): `holders.count`, `holders.distribution_percentage` (Solana buckets: `top_10`, `11_20`, `21_40`, `rest`), `holders.last_updated`.
- Developer: `developer_address`, `developer_holding_percentage`.
- Launch: `launchpad_details` for bonding-curve tokens (`graduation_percentage`, `completed`, `migrated_destination_pool_address`).
- Metadata (`image_url`, `websites`, socials, `description`) is unvetted unless `gt_verified`.
- The docs do not say what this returns for a token with no pools or dead token. Probe section d checks it.

### 4b. Pool token info

`GET /onchain/networks/{network}/pools/{pool_address}/info`: base and quote token objects with the same security and holder fields. `include=pool` adds sentiment and `community_sus_report`. Source: https://docs.coingecko.com/reference/pool-token-info-contract-address

### 4c. Top holders

`GET /onchain/networks/{network}/tokens/{address}/top_holders`. Source: https://docs.coingecko.com/reference/top-token-holders-token-address

- `holders` (default 10, or `max`). **Max 40 on Solana**, 50 elsewhere. `include_pnl_details` (default false). Beta. Analyst+.
- Per holder: `rank`, `address` (the wallet field is `address`, not `account`), `label`, `amount`, `percentage`, `value`, `average_buy_price_usd`, `total_buy_count`, `total_sell_count`, PnL fields, `explorer_url`.

### 4d. Token holders chart

Path `GET /onchain/networks/{network}/tokens/{address}/holders_chart` **UNVERIFIED** (the page fetch failed). Mentioned in the defi analytics overview.

## 5. Derivatives, exchanges, RWA

- **Not researched in this pass**: derivatives tickers, funding rate, and basis endpoints. The brief asked for them, but none were fetched. Check https://docs.coingecko.com/reference/ before relying on them. Our scope is onchain Solana, so these are probably not needed.
- Tokenized stocks: via megafilter `quote_token_preset=rwa_stock` (section 1a). The coins megafilter (`/coins/megafilter`, changelog 2026-12-01) is for CoinGecko coins, not pools.

## 6. Official SDK

- Package: `@coingecko/coingecko-typescript`. Install: `npm install @coingecko/coingecko-typescript`. Setup: `environment: 'pro'` with `proAPIKey`. Node version support and base URL option are not documented.
- Method names: `client.onchain.pools.megafilter.get()`, `client.onchain.networks.pools.multi.getAddresses()`, `client.onchain.networks.pools.ohlcv.getTimeframe()`.
- **Decision: do not depend on it.** Our client is ~400 lines with no dependencies. It runs in Node and route handlers, and provides the URL-keyed cache, serial rate limiter, Retry-After handling, and the pagination logic that the SDK does not expose. Use the SDK's types only if they prove useful.

## 7. Fallback strategy if megafilter excludes dead pools

Pick in this order, depending on what the probe shows.

1. **Age-window megafilter (if dead pools appear).** Bucket by `pool_created_hour_min/max`, `reserve_in_usd_max`, and `h24_volume_usd` close to zero. `build-dataset.ts --source=megafilter` does this.
2. **Forward snapshots (always run).** Call `new_pools` (48h window) and `trending_pools` each day, and store every pool address. Over weeks this captures pools at birth, which is the only unbiased way to see death without a history index. Persist raw responses.
3. **Token-level inactive discovery.** `include_inactive_source=true` on `/onchain/tokens/multi` or simple price, to list tokens whose pools went quiet. Resolve each token to a pool with `/onchain/networks/{network}/tokens/{address}/pools` (**UNVERIFIED** path) or `pools/multi`.
4. **Seeded addresses.** A hand-curated list of known dead Solana pools in `data/seeds/solana-pools.txt`. Use `build-dataset.ts --source=seeds`. Only add addresses that have been verified on a block explorer or GeckoTerminal.
5. **Pool-by-DEX listing.** Not confirmed to exist as a paged endpoint. Do not build on it without checking.

Any dataset built from a dedupe of 1 to 4 is survivor-biased when it comes from only live snapshots. Mark each pool with its discovery source. The manifest records `windows` and `source` for that reason.

## Sources (fetched 2026-12)

- Megafilter: https://docs.coingecko.com/reference/pools-megafilter
- Megafilter changelog: https://docs.coingecko.com/changelog/new-megafilter-endpoint
- New pools: https://docs.coingecko.com/reference/latest-pools-network
- Trending: https://docs.coingecko.com/reference/trending-pools-network
- Top pools: https://docs.coingecko.com/reference/top-pools-network
- Pool by address (multi): https://docs.coingecko.com/reference/pools-addresses
- Pool OHLCV: https://docs.coingecko.com/reference/pool-ohlcv-contract-address
- Pool trades: https://docs.coingecko.com/reference/pool-trades-contract-address
- Token info: https://docs.coingecko.com/reference/token-info-contract-address
- Pool token info: https://docs.coingecko.com/reference/pool-token-info-contract-address
- Top holders: https://docs.coingecko.com/reference/top-token-holders-token-address
- Simple price: https://docs.coingecko.com/reference/onchain-simple-price
- Categories: https://docs.coingecko.com/reference/pools-category
- Querying onchain data (include_inactive_source): https://docs.coingecko.com/docs/querying-onchain-data
- Plan and rate limits: https://docs.coingecko.com/reference/api-usage, https://docs.coingecko.com/docs/errors-and-rate-limits
- SDK: https://docs.coingecko.com/docs/sdk-typescript, https://docs.coingecko.com/docs/sdk-typescript-methods
- Unreachable from WebFetch (client_error): `/reference/onchain-pools-megafilter`, `/reference/onchain-token-info`, `/reference/onchain-pool-info`, `/docs/rate-limits`, `/reference/pools-multi-network-addresses`, `/reference/onchain-token-holders-chart`. Use the slugs above instead.
