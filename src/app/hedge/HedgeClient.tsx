"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Clock, Info, Scale, TriangleAlert } from "lucide-react";
import { Panel } from "@/components/Attribution";
import { FormField, PageHeader, Stat, TONE, signTone } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { fundingHedgeCost, lpHedgeNotional, type HedgeSide } from "@/lib/hedge/funding";
import type { PerpsResponse, XStocksResponse } from "@/lib/server/hedge";
import { validateHedgeInputs } from "@/lib/validation";

const usd = (x: number, d = 0) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d })}`;
const compact = (x: number) => `$${Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(x)}`;
const pct = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? "n/a" : `${x > 0 ? "+" : ""}${x.toFixed(d)}%`);
const tone = (x: number | null | undefined) => (x === null || x === undefined ? TONE.muted : TONE[signTone(x)]);
/** Cost sign: paying (positive) is bad, receiving (negative) is good. */
const costTone = (x: number | null | undefined) => (x === null || x === undefined || x === 0 ? "" : x > 0 ? TONE.negative : TONE.positive);
const price = (x: number | null) => (x === null ? "n/a" : x >= 1 ? x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : x.toPrecision(4));

interface ApiResp {
  perps?: PerpsResponse;
  perpsError?: string;
  xstocks?: XStocksResponse;
  xstocksError?: string;
  /** How the server served each panel; "stale" = the last good panel while CoinGecko fails. */
  perpsServed?: { status: "fresh" | "hit" | "stale"; computedAt: number };
  xstocksServed?: { status: "fresh" | "hit" | "stale"; computedAt: number };
  error?: string;
  /** On a 400 for an unknown token: the tokens that do have perps. */
  tokens?: PerpsResponse["tokens"];
}

export default function HedgeClient() {
  const sp = useSearchParams();
  const [token, setToken] = useState((sp.get("token") ?? "SOL").toUpperCase());
  const [notionalIn, setNotionalIn] = useState(sp.get("notional") ?? "1000");
  const [daysIn, setDaysIn] = useState(sp.get("days") ?? "30");
  const inputs = validateHedgeInputs(notionalIn, daysIn);
  // Last valid values drive the table; invalid entries show an inline error instead of being clamped.
  const [valid, setValid] = useState({ notional: 1000, days: 30 });
  useEffect(() => {
    if (inputs.ok) setValid({ notional: Number(notionalIn), days: Number(daysIn) });
  }, [inputs.ok, notionalIn, daysIn]);
  const { notional, days } = valid;
  const [knownTokens, setKnownTokens] = useState<PerpsResponse["tokens"]>([]);
  const [side, setSide] = useState<HedgeSide>("short");
  const [lpPos, setLpPos] = useState(Number(sp.get("lpPositionUsd")) > 0 ? Number(sp.get("lpPositionUsd")) : 0);
  const [perps, setPerps] = useState<PerpsResponse | null>(null);
  const [perpsErr, setPerpsErr] = useState<string | null>(null);
  const [perpsStaleAt, setPerpsStaleAt] = useState<number | null>(null);
  const [xsStaleAt, setXsStaleAt] = useState<number | null>(null);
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
        setPerps(j.perps ?? null);
        if (j.perps) setKnownTokens(j.perps.tokens);
        else if (j.tokens) setKnownTokens(j.tokens);
        setPerpsErr(j.perpsError ?? j.error ?? null);
        setPerpsStaleAt(j.perpsServed?.status === "stale" ? j.perpsServed.computedAt : null);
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
        setXsStaleAt(j.xstocksServed?.status === "stale" ? j.xstocksServed.computedAt : null);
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

  const tokenOptions = [...knownTokens, ...(knownTokens.some((t) => t.token === token) ? [] : [{ token, venues: 0, oiUsd: 0 }])];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Scale}
        title="Hedge & RWA Monitor"
        description="What does it cost to hedge a Solana token with perpetuals, and are tokenized stocks (xStocks) trading at a premium or discount on Solana? Live CoinGecko data; no figure is estimated or filled in."
      />

      <Panel title="Perp funding & basis" description="Funding cost is recomputed instantly as you change the inputs.">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <FormField id="hg-token" label="Token">
            <NativeSelect id="hg-token" className="w-full" value={token} onChange={(e) => setToken(e.target.value)}>
              {tokenOptions.map((t) => (
                <NativeSelectOption key={t.token} value={t.token}>{t.token}{t.venues ? ` (${t.venues} venues)` : ""}</NativeSelectOption>
              ))}
            </NativeSelect>
          </FormField>
          <FormField id="hg-notional" label="Hedge notional (USD)" error={inputs.errs.notional}>
            <Input id="hg-notional" className="num" type="number" min={1} value={notionalIn} onChange={(e) => setNotionalIn(e.target.value)} aria-invalid={!!inputs.errs.notional} />
          </FormField>
          <FormField id="hg-days" label="Horizon (days)" error={inputs.errs.days}>
            <Input id="hg-days" className="num" type="number" min={1} step={1} value={daysIn} onChange={(e) => setDaysIn(e.target.value)} aria-invalid={!!inputs.errs.days} />
          </FormField>
          <FormField id="hg-side" label="Perp side">
            <NativeSelect id="hg-side" className="w-full" value={side} onChange={(e) => setSide(e.target.value as HedgeSide)}>
              <NativeSelectOption value="short">short (hedges a long)</NativeSelectOption>
              <NativeSelectOption value="long">long (hedges a short)</NativeSelectOption>
            </NativeSelect>
          </FormField>
        </div>
        <div className="mt-3 grid gap-3 rounded-2xl border bg-surface p-3 lg:grid-cols-[auto_auto_1fr] lg:items-start">
          <FormField id="hg-lp" label="Hedge an LP position (USD value)" hint="Delta of a 50/50 LP is half its value" className="lg:w-56">
            <Input id="hg-lp" className="num" type="number" min={0} value={lpPos || ""} placeholder="e.g. 2000" onChange={(e) => setLpPos(Number(e.target.value) || 0)} />
          </FormField>
          <div className="lg:pt-[22px]">
            <Button variant="secondary" disabled={!(lpPos > 0)} onClick={() => setNotionalIn(String(Math.round(lpHedgeNotional(lpPos) * 100) / 100))}>Set notional to LP delta ({usd(lpHedgeNotional(lpPos))})</Button>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground lg:pt-[22px]">
            A 50/50 AMM LP is long about half its value in the volatile token today; shorting that notional neutralizes price delta only. It does not cover impermanent-loss convexity, pool death or concentrated-range deltas.{" "}
            <Link href="/lp" className="inline-flex items-center gap-1 text-foreground underline underline-offset-2 hover:text-brand">Compute an LP position in LP Lab<ArrowRight className="size-3" aria-hidden /></Link>
          </p>
        </div>
        {perpsErr && (
          <Alert variant="destructive" className="mt-3">
            <TriangleAlert aria-hidden />
            <AlertTitle>Perp data unavailable</AlertTitle>
            <AlertDescription>{perpsErr}</AlertDescription>
          </Alert>
        )}
        {perpsStaleAt !== null && <StaleNote at={perpsStaleAt} className="mt-3" />}
        {perpsBusy && !perps && (
          <div className="mt-4 space-y-3" aria-busy="true" aria-label="Loading perps from CoinGecko">
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>
            <Skeleton className="h-48" />
          </div>
        )}

        {perps && (
          <div className={cn("transition-opacity", perpsBusy && "opacity-60")} aria-busy={perpsBusy || undefined}>
            <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4">
              <Stat label="OI-weighted funding (APR)" value={pct(wAnn)} hint={`${perps.summary.venues} venues, ${compact(perps.summary.oiUsd)} open interest`} tone={signTone(wAnn)} />
              <Stat
                label={`Funding cost, ${side} ${usd(notional)} x ${days}d`}
                value={<span className={costTone(wCost?.usd)}>{wCost ? usd(wCost.usd, 2) : "n/a"}</span>}
                hint={wCost ? (wCost.usd < 0 ? "negative = you receive funding" : "positive = you pay funding") + ` (${pct(wCost.pctOfNotional)} of notional)` : undefined}
                emphasis
              />
              <Stat label="OI-weighted basis" value={pct(perps.summary.oiWeightedBasisPct, 3)} hint="perp vs index, + = perp above" />
              <Stat
                label="Best venue for a short"
                value={<span className="text-base">{perps.summary.bestShort ? `${perps.summary.bestShort.market}` : "n/a"}</span>}
                hint={perps.summary.bestShort ? `${perps.summary.bestShort.symbol}, ${pct(perps.summary.bestShort.annualizedPct)} APR` : undefined}
              />
            </div>
            <div className="mt-4 max-h-[28rem] overflow-auto rounded-2xl border">
              <Table className="text-xs">
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>Venue</TableHead><TableHead>Contract</TableHead><TableHead className="text-right">Price</TableHead><TableHead className="text-right">Basis</TableHead>
                    <TableHead className="text-right">Funding / interval</TableHead><TableHead className="text-right">APR</TableHead><TableHead className="text-right">Cost ({side}, {days}d)</TableHead>
                    <TableHead className="text-right">Open interest</TableHead><TableHead className="text-right">24h volume</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={`${r.exchangeId}:${r.symbol}`}>
                      <TableCell className="font-medium">{r.market}</TableCell>
                      <TableCell className="num">{r.tradeUrl ? <a className="underline decoration-border underline-offset-2 hover:text-brand" href={r.tradeUrl} target="_blank" rel="noopener noreferrer">{r.symbol}</a> : r.symbol}</TableCell>
                      <TableCell className="num text-right">{price(r.price)}</TableCell>
                      <TableCell className={cn("num text-right", tone(r.basisPct))}>{pct(r.basisPct, 3)}</TableCell>
                      <TableCell className={cn("num text-right", tone(r.fundingRatePct))} title={r.fundingPrecise ? "full precision (global /derivatives)" : "rounded to 3 decimals by CoinGecko"}>
                        {r.fundingRatePct === null ? "n/a" : `${r.fundingRatePct.toFixed(r.fundingPrecise ? 4 : 3)}% / ${r.intervalHours}h${r.intervalHours !== 8 ? "*" : ""}`}
                      </TableCell>
                      <TableCell className={cn("num text-right", tone(r.annualizedFundingPct))}>{pct(r.annualizedFundingPct, 1)}</TableCell>
                      <TableCell className={cn("num text-right font-medium", r.cost ? costTone(r.cost.usd) : "")}>{r.cost ? usd(r.cost.usd, 2) : "n/a"}</TableCell>
                      <TableCell className="num text-right">{compact(r.oiUsd)}</TableCell>
                      <TableCell className="num text-right">{compact(r.volume24hUsd)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!rows.length && <p className="p-3 text-sm text-muted-foreground">No perpetual with open interest found for {perps.token} on the queried venues.</p>}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {perps.coverage.note} Venues answered: {perps.coverage.venuesOk.length}/{perps.coverage.venuesQueried}
              {perps.coverage.venuesFailed.length > 0 && <span className="text-warning"> (failed: {perps.coverage.venuesFailed.map((v) => v.id).join(", ")})</span>}. As of {new Date(perps.coverage.fetchedAt).toISOString().slice(11, 19)} UTC. * funding interval assumed (see below).
            </p>
            <Alert variant="info" className="mt-3">
              <Info aria-hidden />
              <AlertTitle>Method notes</AlertTitle>
              <AlertDescription><ul className="list-disc space-y-1 pl-4 text-xs">{perps.notes.map((n) => <li key={n}>{n}</li>)}</ul></AlertDescription>
            </Alert>
          </div>
        )}
      </Panel>

      <Panel
        title="Tokenized stocks (xStocks) premium / discount on Solana"
        actions={xs && (
          <Badge variant={xs.marketOpen ? "success" : "warning"}>
            <Clock aria-hidden />{xs.marketOpen ? "US session open" : "US session closed"}
          </Badge>
        )}
      >
        {xsErr && (
          <Alert variant="destructive">
            <TriangleAlert aria-hidden />
            <AlertTitle>xStocks data unavailable</AlertTitle>
            <AlertDescription>{xsErr}</AlertDescription>
          </Alert>
        )}
        {xsStaleAt !== null && <StaleNote at={xsStaleAt} />}
        {!xs && !xsErr && (
          <div className="space-y-2" aria-busy="true" aria-label="Loading xStocks from CoinGecko">
            <Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /><Skeleton className="mt-3 h-56" />
          </div>
        )}
        {xs && (
          <>
            <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[max-content_1fr]">
              <dt className="font-medium text-foreground">Premium vs underlying</dt><dd className="text-muted-foreground">{xs.comparison.primary}</dd>
              <dt className="font-medium text-foreground">Premium vs CoinGecko</dt><dd className="text-muted-foreground">{xs.comparison.secondary}</dd>
              <dt className="font-medium text-foreground">Coverage</dt>
              <dd className="text-muted-foreground">
                {xs.coverage.categoryCoins} coins in CoinGecko category <span className="num text-foreground/90">{xs.coverage.category}</span>, {xs.coverage.withSolanaMint} with a Solana mint, {xs.coverage.withOnchainPrice} with an onchain price, {xs.coverage.withUnderlyingReference} with an underlying reference.
                {" "}Market now: <span className={xs.marketOpen ? "text-success" : "text-warning"}>{xs.marketOpen ? "US session open" : "US session closed"}</span>.
              </dd>
            </dl>
            <div className="mt-3 flex items-center gap-2">
              <Switch id="hide-thin" checked={hideThin} onCheckedChange={setHideThin} />
              <Label htmlFor="hide-thin" className="text-xs font-normal text-muted-foreground">
                Hide tokens with pool liquidity under $50k ({(xs.rows.length - xRows.length) > 0 ? `${xs.rows.length - xRows.length} hidden` : "none hidden"})
              </Label>
            </div>
            <div className="mt-3 max-h-[28rem] overflow-auto rounded-2xl border">
              <Table className="text-xs">
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>Token</TableHead><TableHead className="text-right">Onchain price</TableHead><TableHead className="text-right">Underlying ref</TableHead>
                    <TableHead className="text-right">Premium vs underlying</TableHead><TableHead className="text-right">CoinGecko price</TableHead><TableHead className="text-right">Premium vs CG</TableHead>
                    <TableHead className="text-right">Liquidity</TableHead><TableHead className="text-right">24h vol (onchain)</TableHead><TableHead>Flags</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {xRows.map((r) => (
                    <TableRow key={r.id} title={`${r.name} ${r.mint}`}>
                      <TableCell className="font-medium">{r.symbol}</TableCell>
                      <TableCell className="num text-right">{price(r.onchainPrice)}</TableCell>
                      <TableCell className="num text-right" title={r.underlying ? `median index of ${r.underlying.venues.join(", ")}` : "no perp lists this ticker"}>{r.underlying ? price(r.underlying.price) : <span className="text-muted-foreground">no reference</span>}</TableCell>
                      <TableCell className={cn("num text-right font-medium", tone(r.premiumVsUnderlyingPct))}>{pct(r.premiumVsUnderlyingPct)}</TableCell>
                      <TableCell className="num text-right">{price(r.cgPrice)}</TableCell>
                      <TableCell className={cn("num text-right", tone(r.premiumVsCgPct))}>{pct(r.premiumVsCgPct)}</TableCell>
                      <TableCell className="num text-right">{r.liquidityUsd === null ? "n/a" : compact(r.liquidityUsd)}</TableCell>
                      <TableCell className="num text-right">{r.onchainVolume24hUsd === null ? "n/a" : compact(r.onchainVolume24hUsd)}</TableCell>
                      <TableCell className="max-w-72 whitespace-normal text-warning">
                        {r.warnings.length > 0 && <span className="inline-flex items-start gap-1"><TriangleAlert className="mt-px size-3 shrink-0" aria-hidden />{r.warnings.join("; ")}</span>}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <Alert variant="warning" className="mt-3">
              <TriangleAlert aria-hidden />
              <AlertTitle>Caveats</AlertTitle>
              <AlertDescription><ul className="list-disc space-y-1 pl-4 text-xs">{xs.caveats.map((c) => <li key={c}>{c}</li>)}</ul></AlertDescription>
            </Alert>
          </>
        )}
      </Panel>
    </div>
  );
}

function StaleNote({ at, className }: { at: number; className?: string }) {
  return (
    <Alert className={className} data-testid="stale-panel">
      <TriangleAlert aria-hidden />
      <AlertTitle>Showing the last good data</AlertTitle>
      <AlertDescription>CoinGecko is not answering right now, so this panel shows data from {new Date(at).toLocaleTimeString()}. Reload in a minute for live numbers.</AlertDescription>
    </Alert>
  );
}
