"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { Panel } from "@/components/Attribution";
import { fundingHedgeCost, lpHedgeNotional, type HedgeSide } from "@/lib/hedge/funding";
import type { PerpsResponse, XStocksResponse } from "@/lib/server/hedge";

const usd = (x: number, d = 0) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d })}`;
const compact = (x: number) => `$${Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(x)}`;
const pct = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? "n/a" : `${x > 0 ? "+" : ""}${x.toFixed(d)}%`);
const tone = (x: number | null | undefined) => (x === null || x === undefined ? "text-zinc-500" : x < 0 ? "text-red-400" : "text-emerald-400");
const price = (x: number | null) => (x === null ? "n/a" : x >= 1 ? x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : x.toPrecision(4));

interface ApiResp {
  perps?: PerpsResponse;
  perpsError?: string;
  xstocks?: XStocksResponse;
  xstocksError?: string;
  error?: string;
}

function Stat({ label, value, sub, cls }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="rounded border border-zinc-800 p-3">
      <div className="text-xs uppercase text-zinc-500">{label}</div>
      <div className={`mt-1 font-mono text-lg ${cls ?? ""}`}>{value}</div>
      {sub && <div className="mt-1 text-xs text-zinc-500">{sub}</div>}
    </div>
  );
}

export default function HedgeClient() {
  const sp = useSearchParams();
  const [token, setToken] = useState((sp.get("token") ?? "SOL").toUpperCase());
  const [notional, setNotional] = useState(Number(sp.get("notional")) > 0 ? Number(sp.get("notional")) : 1000);
  const [days, setDays] = useState(Number(sp.get("days")) > 0 ? Number(sp.get("days")) : 30);
  const [side, setSide] = useState<HedgeSide>("short");
  const [lpPos, setLpPos] = useState(Number(sp.get("lpPositionUsd")) > 0 ? Number(sp.get("lpPositionUsd")) : 0);
  const [perps, setPerps] = useState<PerpsResponse | null>(null);
  const [perpsErr, setPerpsErr] = useState<string | null>(null);
  const [perpsBusy, setPerpsBusy] = useState(false);
  const [xs, setXs] = useState<XStocksResponse | null>(null);
  const [xsErr, setXsErr] = useState<string | null>(null);
  const [hideThin, setHideThin] = useState(true);

  useEffect(() => {
    let dead = false;
    setPerpsBusy(true);
    setPerpsErr(null);
    fetch(`/api/hedge?panel=perps&token=${encodeURIComponent(token)}`)
      .then((r) => r.json() as Promise<ApiResp>)
      .then((j) => {
        if (dead) return;
        if (j.perps) setPerps(j.perps);
        setPerpsErr(j.perpsError ?? j.error ?? null);
      })
      .catch((e) => !dead && setPerpsErr(String(e)))
      .finally(() => !dead && setPerpsBusy(false));
    return () => {
      dead = true;
    };
  }, [token]);

  useEffect(() => {
    let dead = false;
    fetch("/api/hedge?panel=xstocks")
      .then((r) => r.json() as Promise<ApiResp>)
      .then((j) => {
        if (dead) return;
        if (j.xstocks) setXs(j.xstocks);
        setXsErr(j.xstocksError ?? j.error ?? null);
      })
      .catch((e) => !dead && setXsErr(String(e)));
    return () => {
      dead = true;
    };
  }, []);

  // Costs are recomputed locally with the same pure functions the server uses, so inputs react instantly.
  const rows = useMemo(
    () =>
      (perps?.rows ?? []).map((r) => ({
        ...r,
        cost: r.fundingRatePct === null ? null : fundingHedgeCost(notional, r.fundingRatePct, r.intervalHours, days, side),
      })),
    [perps, notional, days, side],
  );
  const wAnn = perps?.summary.oiWeightedFundingAnnualizedPct ?? null;
  const wCost = wAnn === null ? null : fundingHedgeCost(notional, wAnn / (3 * 365), 8, days, side);

  const xRows = useMemo(() => (xs?.rows ?? []).filter((r) => !hideThin || (r.liquidityUsd ?? 0) >= 50_000), [xs, hideThin]);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Hedge &amp; RWA Monitor</h1>
      <p className="max-w-3xl text-sm text-zinc-400">
        What does it cost to hedge a Solana token with perpetuals, and are tokenized stocks (xStocks) trading at a premium or discount on Solana? Live CoinGecko data; no figure is estimated or filled in.
      </p>

      <Panel title="Perp funding & basis">
        <div className="flex flex-wrap items-end gap-3">
          <label>Token
            <select value={token} onChange={(e) => setToken(e.target.value)}>
              {[...(perps?.tokens ?? []), ...((perps?.tokens ?? []).some((t) => t.token === token) ? [] : [{ token, venues: 0, oiUsd: 0 }])].map((t) => (
                <option key={t.token} value={t.token}>{t.token}{t.venues ? ` (${t.venues} venues)` : ""}</option>
              ))}
            </select>
          </label>
          <label>Hedge notional (USD)<input type="number" min={1} value={notional} onChange={(e) => setNotional(Number(e.target.value) || 1)} className="w-32" /></label>
          <label>Horizon (days)<input type="number" min={1} value={days} onChange={(e) => setDays(Number(e.target.value) || 1)} className="w-24" /></label>
          <label>Perp side
            <select value={side} onChange={(e) => setSide(e.target.value as HedgeSide)}>
              <option value="short">short (hedges a long)</option>
              <option value="long">long (hedges a short)</option>
            </select>
          </label>
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3 rounded border border-zinc-800 p-3">
          <label title="Delta of a 50/50 constant-product LP is half the position value">Hedge an LP position (USD value)
            <input type="number" min={0} value={lpPos || ""} placeholder="e.g. 2000" onChange={(e) => setLpPos(Number(e.target.value) || 0)} className="w-32" />
          </label>
          <button className="btn" disabled={!(lpPos > 0)} onClick={() => setNotional(lpHedgeNotional(lpPos))}>Set notional to LP delta ({usd(lpHedgeNotional(lpPos))})</button>
          <p className="max-w-xl text-xs text-zinc-500">
            A 50/50 AMM LP is long about half its value in the volatile token today; shorting that notional neutralizes price delta only. It does not cover impermanent-loss convexity, pool death or concentrated-range deltas.{" "}
            <Link href="/lp" className="underline hover:text-zinc-300">Compute an LP position in LP Lab</Link>.
          </p>
        </div>
        {perpsErr && <p className="mt-3 text-sm text-red-400">{perpsErr}</p>}
        {perpsBusy && <p className="mt-3 text-sm text-zinc-500">Loading perps from CoinGecko…</p>}

        {perps && (
          <>
            <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="OI-weighted funding (APR)" value={pct(wAnn)} sub={`${perps.summary.venues} venues, ${compact(perps.summary.oiUsd)} open interest`} cls={tone(wAnn)} />
              <Stat
                label={`Funding cost, ${side} ${usd(notional)} x ${days}d`}
                value={wCost ? `${usd(wCost.usd, 2)}` : "n/a"}
                sub={wCost ? (wCost.usd < 0 ? "negative = you receive funding" : "positive = you pay funding") + ` (${pct(wCost.pctOfNotional)} of notional)` : undefined}
                cls={wCost ? (wCost.usd > 0 ? "text-red-400" : "text-emerald-400") : ""}
              />
              <Stat label="OI-weighted basis" value={pct(perps.summary.oiWeightedBasisPct, 3)} sub="perp vs index, + = perp above" />
              <Stat
                label="Best venue for a short"
                value={perps.summary.bestShort ? `${perps.summary.bestShort.market}` : "n/a"}
                sub={perps.summary.bestShort ? `${perps.summary.bestShort.symbol}, ${pct(perps.summary.bestShort.annualizedPct)} APR` : undefined}
              />
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead className="text-zinc-500">
                  <tr><th>Venue</th><th>Contract</th><th className="text-right">Price</th><th className="text-right">Basis</th><th className="text-right">Funding / interval</th><th className="text-right">APR</th><th className="text-right">Cost ({side}, {days}d)</th><th className="text-right">Open interest</th><th className="text-right">24h volume</th></tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`${r.exchangeId}:${r.symbol}`} className="border-t border-zinc-800">
                      <td>{r.market}</td>
                      <td>{r.tradeUrl ? <a className="underline hover:text-zinc-300" href={r.tradeUrl} target="_blank" rel="noopener noreferrer">{r.symbol}</a> : r.symbol}</td>
                      <td className="text-right">{price(r.price)}</td>
                      <td className={`text-right ${tone(r.basisPct)}`}>{pct(r.basisPct, 3)}</td>
                      <td className={`text-right ${tone(r.fundingRatePct)}`} title={r.fundingPrecise ? "full precision (global /derivatives)" : "rounded to 3 decimals by CoinGecko"}>
                        {r.fundingRatePct === null ? "n/a" : `${r.fundingRatePct.toFixed(r.fundingPrecise ? 4 : 3)}% / ${r.intervalHours}h${r.intervalHours !== 8 ? "*" : ""}`}
                      </td>
                      <td className={`text-right ${tone(r.annualizedFundingPct)}`}>{pct(r.annualizedFundingPct, 1)}</td>
                      <td className={`text-right ${r.cost ? (r.cost.usd > 0 ? "text-red-400" : "text-emerald-400") : ""}`}>{r.cost ? usd(r.cost.usd, 2) : "n/a"}</td>
                      <td className="text-right">{compact(r.oiUsd)}</td>
                      <td className="text-right">{compact(r.volume24hUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!rows.length && <p className="mt-2 text-sm text-zinc-500">No perpetual with open interest found for {perps.token} on the queried venues.</p>}
            </div>
            <p className="mt-2 text-xs text-zinc-500">
              {perps.coverage.note} Venues answered: {perps.coverage.venuesOk.length}/{perps.coverage.venuesQueried}
              {perps.coverage.venuesFailed.length > 0 && <span className="text-amber-400"> (failed: {perps.coverage.venuesFailed.map((v) => v.id).join(", ")})</span>}. As of {new Date(perps.coverage.fetchedAt).toISOString().slice(11, 19)} UTC. * funding interval assumed (see below).
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-zinc-400">
              {perps.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
          </>
        )}
      </Panel>

      <Panel title="Tokenized stocks (xStocks) premium / discount on Solana">
        {xsErr && <p className="text-sm text-red-400">{xsErr}</p>}
        {!xs && !xsErr && <p className="text-sm text-zinc-500">Loading xStocks from CoinGecko…</p>}
        {xs && (
          <>
            <div className="space-y-1 text-xs text-zinc-400">
              <p><span className="text-zinc-200">Premium vs underlying:</span> {xs.comparison.primary}</p>
              <p><span className="text-zinc-200">Premium vs CoinGecko:</span> {xs.comparison.secondary}</p>
              <p>
                Coverage: {xs.coverage.categoryCoins} coins in CoinGecko category <span className="font-mono">{xs.coverage.category}</span>, {xs.coverage.withSolanaMint} with a Solana mint, {xs.coverage.withOnchainPrice} with an onchain price, {xs.coverage.withUnderlyingReference} with an underlying reference.
                Market now: <span className={xs.marketOpen ? "text-emerald-400" : "text-amber-400"}>{xs.marketOpen ? "US session open" : "US session closed"}</span>.
              </p>
            </div>
            <label className="mt-3 flex items-center gap-2 text-xs text-zinc-400"><input type="checkbox" className="!w-auto" checked={hideThin} onChange={(e) => setHideThin(e.target.checked)} />Hide tokens with pool liquidity under $50k ({(xs.rows.length - xRows.length) > 0 ? `${xs.rows.length - xRows.length} hidden` : "none hidden"})</label>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead className="text-zinc-500">
                  <tr><th>Token</th><th className="text-right">Onchain price</th><th className="text-right">Underlying ref</th><th className="text-right">Premium vs underlying</th><th className="text-right">CoinGecko price</th><th className="text-right">Premium vs CG</th><th className="text-right">Liquidity</th><th className="text-right">24h vol (onchain)</th><th>Flags</th></tr>
                </thead>
                <tbody>
                  {xRows.map((r) => (
                    <tr key={r.id} className="border-t border-zinc-800" title={`${r.name} ${r.mint}`}>
                      <td>{r.symbol}</td>
                      <td className="text-right">{price(r.onchainPrice)}</td>
                      <td className="text-right" title={r.underlying ? `median index of ${r.underlying.venues.join(", ")}` : "no perp lists this ticker"}>{r.underlying ? price(r.underlying.price) : "no reference"}</td>
                      <td className={`text-right ${tone(r.premiumVsUnderlyingPct)}`}>{pct(r.premiumVsUnderlyingPct)}</td>
                      <td className="text-right">{price(r.cgPrice)}</td>
                      <td className={`text-right ${tone(r.premiumVsCgPct)}`}>{pct(r.premiumVsCgPct)}</td>
                      <td className="text-right">{r.liquidityUsd === null ? "n/a" : compact(r.liquidityUsd)}</td>
                      <td className="text-right">{r.onchainVolume24hUsd === null ? "n/a" : compact(r.onchainVolume24hUsd)}</td>
                      <td className="text-amber-400/90">{r.warnings.join("; ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-zinc-400">
              {xs.caveats.map((c) => <li key={c}>{c}</li>)}
            </ul>
          </>
        )}
      </Panel>
    </div>
  );
}
