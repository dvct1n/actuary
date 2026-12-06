import { ImageResponse } from "next/og";

export const runtime = "nodejs";

const W = 1200;
const H = 630;

/** GET /api/og/site?title=...  ->  1200x630 share image used by every page's Open Graph / Twitter tags. */
export function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("title") ?? "";
  const title = raw.trim().slice(0, 80) || "Life tables for Solana pools";
  return new ImageResponse(
    (
      <div style={{ width: W, height: H, display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 72, background: "linear-gradient(135deg, #09090b 0%, #1e1033 100%)", color: "#fafafa", fontFamily: "sans-serif" }}>
        <div style={{ display: "flex", fontSize: 30, letterSpacing: 6, color: "#c4b5fd" }}>ACTUARY</div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", fontSize: 76, fontWeight: 800, lineHeight: 1.1 }}>{title}</div>
          <div style={{ display: "flex", fontSize: 32, color: "#a1a1aa", marginTop: 24 }}>Price the risk that a Solana pool dies, like an insurance life table.</div>
        </div>
        <div style={{ display: "flex", fontSize: 24, color: "#a1a1aa" }}>Data: CoinGecko</div>
      </div>
    ),
    { width: W, height: H, headers: { "cache-control": "public, max-age=86400" } },
  );
}
