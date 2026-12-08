import { ImageResponse } from "next/og";
import { CoinGeckoError } from "@/lib/coingecko";
import { getCardCached, parseCardQuery, pct } from "@/lib/server/blink";
import { poolStateText } from "@/lib/server/riskcard";

export const runtime = "nodejs";
export const maxDuration = 30;

const W = 1200;
const H = 630;
const CORS = { "access-control-allow-origin": "*" };
const COLORS = { ok: "#34d399", caution: "#fbbf24", block: "#f87171" } as const;

function bar(p: number) {
  // Same >= cut-offs as the verdict (RISK_THRESHOLDS: block p7d >= 0.5, caution p7d >= 0.2).
  return p >= 0.5 ? "#f87171" : p >= 0.2 ? "#fbbf24" : "#34d399";
}

function Row({ label, p }: { label: string; p: number | null }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", marginBottom: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 26, color: "#d4d4d8" }}>
        <span>{label}</span>
        <span style={{ fontWeight: 700 }}>{p === null ? "n/a" : pct(p, 2)}</span>
      </div>
      <div style={{ display: "flex", marginTop: 6, height: 14, background: "#27272a", borderRadius: 8 }}>
        {p !== null && <div style={{ display: "flex", height: 14, width: `${Math.max(1, Math.min(100, p * 100))}%`, background: bar(p), borderRadius: 8 }} />}
      </div>
    </div>
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ width: W, height: H, display: "flex", flexDirection: "column", background: "#09090b", color: "#fafafa", padding: 48, fontFamily: "sans-serif" }}>
      {children}
    </div>
  );
}

/** GET /api/og/riskcard?pool=<pool|mint>  ->  PNG of the card (used as the Blink icon). */
export async function GET(req: Request) {
  const q = parseCardQuery(new URL(req.url));
  if ("error" in q) return new Response(q.error, { status: 400, headers: CORS });
  try {
    const cr = await getCardCached(q);
    const r = cr.value;
    const c = r.card;
    const stale = cr.status === "stale";
    const img = new ImageResponse(
      (
        <Frame>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ display: "flex", flexDirection: "column" }}>
              <div style={{ display: "flex", fontSize: 26, color: "#34d399", letterSpacing: 4 }}>ACTUARY RISK CARD</div>
              <div style={{ display: "flex", fontSize: 64, fontWeight: 800, marginTop: 4 }}>{r.baseToken.symbol}</div>
              <div style={{ display: "flex", fontSize: 26, color: "#a1a1aa" }}>{`${c.pool.name} on ${c.pool.dex} | reserve $${Math.round(c.pool.reserveUsd).toLocaleString("en-US")}`}</div>
            </div>
            <div style={{ display: "flex", border: `4px solid ${COLORS[c.verdict]}`, color: COLORS[c.verdict], fontSize: 52, fontWeight: 800, padding: "12px 32px", borderRadius: 16 }}>
              {c.verdict.toUpperCase()}
            </div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", marginTop: 20, minHeight: 64, fontSize: 22, color: COLORS[c.verdict] }}>
            {(c.poolState.status === "dead"
              ? [`Already dead: ${poolStateText(c.poolState)}`]
              : c.verdictReasons.slice(0, 2)
            ).map((t) => (
              <span key={t} style={{ display: "flex" }}>{clip(t, 95)}</span>
            ))}
            {stale && <span style={{ display: "flex", color: "#fbbf24" }}>{`Last good card from ${new Date(cr.computedAt).toISOString().slice(11, 16)} UTC: live data is temporarily unavailable.`}</span>}
            {!c.death && <span style={{ display: "flex", color: "#a1a1aa" }}>Both sides are majors/stablecoins: death probabilities not applicable.</span>}
            {c.poolState.status === "dead" && <span style={{ display: "flex", color: "#a1a1aa" }}>Pool already dead: the model&apos;s probabilities below do not apply.</span>}
            {c.sizing && c.sizing.fraction === 0 && c.sizing.status !== "dead" && (
              <span style={{ display: "flex", color: "#a1a1aa" }}>Max size $0: no positive edge found historically for pools like this.</span>
            )}
          </div>
          <div style={{ display: "flex", flexDirection: "column", marginTop: 12 }}>
            <Row label="P(death) 1 day" p={c.death?.p1d ?? null} />
            <Row label="P(death) 7 days" p={c.death?.p7d ?? null} />
            <Row label="P(death) 30 days" p={c.death?.p30d ?? null} />
          </div>
          <div style={{ display: "flex", marginTop: "auto", justifyContent: "space-between", fontSize: 22, color: "#a1a1aa" }}>
            <span>{`$${q.sizeUsd.toLocaleString("en-US")} trade: cost ${c.slippagePct.toFixed(2)}%, impact ${c.priceImpactPct.toFixed(2)}% (${c.costSource === "jupiter" ? "Jupiter" : "model"}) | model ${c.modelVersion}`}</span>
            <span>Data: CoinGecko</span>
          </div>
        </Frame>
      ),
      // A stale or incomplete card is not cached anywhere, so the next view gets a fresh image.
      { width: W, height: H, headers: { ...CORS, "cache-control": stale || cr.stored === false ? "no-store" : "public, max-age=60" } },
    );
    return img;
  } catch (e) {
    const msg = e instanceof CoinGeckoError ? "CoinGecko request failed" : e instanceof Error ? e.message.slice(0, 80) : "error";
    return new ImageResponse(
      (
        <Frame>
          <div style={{ display: "flex", fontSize: 40, color: "#f87171" }}>Actuary Risk Card unavailable</div>
          <div style={{ display: "flex", fontSize: 28, color: "#a1a1aa", marginTop: 16 }}>{msg}</div>
        </Frame>
      ),
      // Errors are never cached (ImageResponse's default is public, immutable, max-age one year).
      { width: W, height: H, status: 502, headers: { ...CORS, "cache-control": "no-store" } },
    );
  }
}
