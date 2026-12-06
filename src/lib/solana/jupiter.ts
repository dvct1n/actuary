import { Connection, VersionedTransaction } from "@solana/web3.js";
import { Buffer } from "buffer";
import { MAINNET_SWAP_ENABLED, SOL_MINT } from "./config";

const BASE = "https://lite-api.jup.ag";

export interface JupQuote {
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  slippageBps: number;
  routePlan?: unknown[];
  [k: string]: unknown;
}

export async function getQuote(outputMint: string, lamports: number, slippageBps = 50): Promise<JupQuote> {
  // A SOL -> SOL quote is circular (Jupiter rejects it); never send it.
  if (outputMint === SOL_MINT) throw new Error("Input and output mint are both SOL; nothing to quote.");
  const u = new URL(`${BASE}/swap/v1/quote`);
  u.searchParams.set("inputMint", SOL_MINT);
  u.searchParams.set("outputMint", outputMint);
  u.searchParams.set("amount", String(Math.floor(lamports)));
  u.searchParams.set("slippageBps", String(slippageBps));
  const r = await fetch(u);
  if (!r.ok) throw new Error(`Jupiter quote ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

export async function getSolUsd(): Promise<number> {
  const r = await fetch(`${BASE}/price/v3?ids=${SOL_MINT}`);
  if (!r.ok) throw new Error(`Jupiter price ${r.status}`);
  const j = await r.json();
  const p = j?.[SOL_MINT]?.usdPrice;
  if (typeof p !== "number") throw new Error("No SOL price returned");
  return p;
}

/**
 * Real swap: MAINNET ONLY, behind NEXT_PUBLIC_ENABLE_MAINNET_SWAP=true.
 * Jupiter has no devnet liquidity. Caller must pass a mainnet Connection and a
 * wallet sendTransaction. Never reached in the default (paper) configuration.
 */
export async function executeMainnetSwap(
  quote: JupQuote,
  userPublicKey: string,
  mainnetConnection: Connection,
  send: (tx: VersionedTransaction, c: Connection) => Promise<string>,
): Promise<string> {
  if (!MAINNET_SWAP_ENABLED) throw new Error("Mainnet swap disabled (NEXT_PUBLIC_ENABLE_MAINNET_SWAP != true)");
  const r = await fetch(`${BASE}/swap/v1/swap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey, dynamicComputeUnitLimit: true }),
  });
  if (!r.ok) throw new Error(`Jupiter swap ${r.status}`);
  const { swapTransaction } = await r.json();
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
  return send(tx, mainnetConnection);
}
