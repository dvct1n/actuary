/**
 * Devnet receipt round trip without a browser wallet.
 *
 *   npx tsx scripts/receipt-roundtrip.ts
 *
 * 1. Load or generate a throwaway devnet Keypair (saved to .devnet-payer.json, which is git-ignored, so it can
 *    be funded once at https://faucet.solana.com and reused; override the path with DEVNET_PAYER_FILE).
 * 2. If the balance is too low, request a devnet airdrop (a few retries; the public RPC faucet is rate limited
 *    and may be closed, in which case the script stops with exit code 2 and prints the address to fund).
 * 3. Hash a sample receipt payload and send it as an `actuary:v1:<kind>:<sha256>` Memo transaction,
 *    using the same functions as the /receipts page (src/lib/solana/receipt-client.ts).
 * 4. Fetch the transaction back, parse the memo, recompute the hash from the payload and compare.
 *
 * Behind a proxy that re-terminates TLS, run with NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=<bundle>.
 */
import fs from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, sendAndConfirmTransaction } from "@solana/web3.js";
import type { ReceiptPayload } from "../src/lib/types";
import { buildReceiptTx, fetchMemo, hashPayload, memoText, parseMemo } from "../src/lib/solana/receipt-client";

const RPC = process.env.ROUNDTRIP_RPC_URL || "https://api.devnet.solana.com";
if (/mainnet/i.test(RPC)) throw new Error("Refusing to run against mainnet.");
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function loadPayer(): Keypair {
  const file = process.env.DEVNET_PAYER_FILE || ".devnet-payer.json";
  if (fs.existsSync(file)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

async function airdrop(c: Connection, kp: Keypair): Promise<boolean> {
  const delays = [0, 4000, 8000, 16000];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await sleep(delays[i]);
    try {
      const sig = await c.requestAirdrop(kp.publicKey, LAMPORTS_PER_SOL / 2);
      const bh = await c.getLatestBlockhash();
      await c.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      console.log(`airdrop ok (attempt ${i + 1}): ${sig}`);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.log(`airdrop attempt ${i + 1}/${delays.length} failed: ${msg.slice(0, 160)}`);
      if (/\b410\b|faucet is closed/i.test(msg)) return false; // permanent, do not retry
    }
  }
  return false;
}

async function main() {
  const c = new Connection(RPC, "confirmed");
  const kp = loadPayer();
  console.log(`cluster rpc: ${RPC}\nthrowaway payer: ${kp.publicKey.toBase58()}`);

  const balance = await c.getBalance(kp.publicKey);
  console.log(`balance: ${balance / LAMPORTS_PER_SOL} SOL`);
  if (balance < 10_000 && !(await airdrop(c, kp))) {
    console.error(
      `Airdrop failed. Fund ${kp.publicKey.toBase58()} with a little devnet SOL (https://faucet.solana.com) and re-run; the key is kept in .devnet-payer.json.`,
    );
    process.exit(2);
  }

  const payload: Omit<ReceiptPayload, "createdAt"> & { createdAt: number } = {
    kind: "riskcard",
    params: { pool: "roundtrip-demo", sizeUsd: 100, bankrollUsd: 1000 },
    dataVersion: "roundtrip-demo",
    modelVersion: "roundtrip-demo",
    result: { verdict: "caution", p7d: 0.12 },
    createdAt: Math.floor(Date.now() / 1000),
  };
  const hash = await hashPayload(payload);
  const tx = buildReceiptTx(kp.publicKey, payload.kind, hash);
  const sig = await sendAndConfirmTransaction(c, tx, [kp], { commitment: "confirmed" });
  console.log(`memo sent: ${memoText(payload.kind, hash)}\nsignature: ${sig}\nexplorer: ${explorer(sig)}`);

  // Verify: fetch the tx (retry briefly for indexing lag), parse memo, recompute hash from the payload.
  let memo: string | null = null;
  for (let i = 0; i < 6 && !memo; i++) {
    const r = await fetchMemo(c, sig);
    if (r.status === "failed") throw new Error(`Transaction failed on-chain: ${JSON.stringify(r.err)}`);
    memo = r.status === "ok" ? r.memo : null;
    if (!memo) await sleep(2000);
  }
  if (!memo) throw new Error("Could not read the memo back from the transaction");
  const parsed = parseMemo(memo);
  if (!parsed) throw new Error(`Memo is not an actuary receipt: ${memo}`);
  const recomputed = await hashPayload(JSON.parse(JSON.stringify(payload)), parsed.version);
  const ok = parsed.hash === recomputed && parsed.kind === payload.kind;
  console.log(`on-chain hash  ${parsed.hash}\nrecomputed     ${recomputed}\nVERIFY: ${ok ? "MATCH" : "MISMATCH"}`);

  // Negative control: a tampered payload must not verify.
  const tampered = await hashPayload({ ...payload, result: { verdict: "safe", p7d: 0.01 } });
  console.log(`tampered payload hash differs: ${tampered !== parsed.hash}`);
  if (!ok || tampered === parsed.hash) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
