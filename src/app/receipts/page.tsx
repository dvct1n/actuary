"use client";
import { useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { Panel } from "@/components/Attribution";
import { CLUSTER, explorerTx } from "@/lib/solana/config";
import { takeReceiptDraft } from "@/lib/solana/receipt-draft";
import { buildReceiptTx, fetchMemo, hashPayload, memoText, parseMemo } from "@/lib/solana/receipt-client";

const SAMPLE = JSON.stringify({ kind: "riskcard", params: { pool: "example", sizeUsd: 100 }, dataVersion: "example", modelVersion: "example", result: {}, createdAt: 1700000000 }, null, 2);

export default function ReceiptsPage() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [tab, setTab] = useState<"write" | "verify">("write");
  const [json, setJson] = useState(SAMPLE);
  const [sig, setSig] = useState("");
  useEffect(() => { const d = takeReceiptDraft(); if (d) setJson(d); }, []);
  const [out, setOut] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [verify, setVerify] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function write() {
    setBusy(true); setOut(null); setLink(null);
    try {
      if (!publicKey) throw new Error("Connect a wallet first");
      if (CLUSTER === "mainnet-beta") throw new Error("Receipts are devnet-only in this build");
      const p = JSON.parse(json);
      const hash = await hashPayload(p);
      const kind = String(p.kind ?? "riskcard");
      const tx = buildReceiptTx(publicKey, kind, hash);
      const s = await sendTransaction(tx, connection);
      const bh = await connection.getLatestBlockhash();
      await connection.confirmTransaction({ signature: s, ...bh }, "confirmed");
      setOut(`${memoText(kind, hash)}\nsignature: ${s}`);
      setLink(explorerTx(s));
    } catch (e) { setOut(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  }
  async function airdrop() {
    if (!publicKey) return setOut("Connect a wallet first");
    try {
      const s = await connection.requestAirdrop(publicKey, LAMPORTS_PER_SOL);
      setOut(`Airdrop requested: ${s}`);
    } catch (e) { setOut(`Airdrop failed (devnet faucet is rate limited): ${e instanceof Error ? e.message : e}`); }
  }
  async function doVerify() {
    setBusy(true); setVerify(null);
    try {
      const memo = await fetchMemo(connection, sig.trim());
      if (!memo) throw new Error("No memo found in that transaction (or tx not found on this cluster)");
      const parsed = parseMemo(memo);
      if (!parsed) throw new Error(`Memo is not an actuary:v1 receipt: ${memo}`);
      const hash = await hashPayload(JSON.parse(json));
      setVerify(hash === parsed.hash
        ? { ok: true, text: `MATCH. on-chain ${parsed.hash}\nrecomputed ${hash}` }
        : { ok: false, text: `MISMATCH.\non-chain  ${parsed.hash}\nrecomputed ${hash}` });
    } catch (e) { setVerify({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    setBusy(false);
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Receipts</h1>
      <p className="max-w-3xl text-sm text-zinc-400">Hash a result (sha256 of canonical JSON) and anchor it on Solana {CLUSTER} through the Memo program, so anyone can later verify the numbers were not edited.</p>
      <div className="flex gap-2">
        {(["write", "verify"] as const).map((t) => (
          <button key={t} className={tab === t ? "btn" : "btn-alt"} onClick={() => setTab(t)}>{t === "write" ? "Write receipt" : "Verify"}</button>
        ))}
      </div>
      <Panel title={tab === "write" ? "Write receipt" : "Verify receipt"}>
        {tab === "verify" && <label className="mb-3">Transaction signature<input value={sig} onChange={(e) => setSig(e.target.value)} /></label>}
        <label>ReceiptPayload JSON<textarea rows={12} value={json} onChange={(e) => setJson(e.target.value)} /></label>
        <div className="mt-3 flex gap-3">
          {tab === "write" ? (
            <>
              <button className="btn" disabled={busy || !publicKey} onClick={write}>Write receipt</button>
              <button className="btn-alt" disabled={!publicKey} onClick={airdrop}>Request devnet airdrop (1 SOL)</button>
            </>
          ) : (
            <button className="btn" disabled={busy || !sig} onClick={doVerify}>Verify</button>
          )}
        </div>
        {tab === "write" && !publicKey && <p className="mt-2 text-xs text-zinc-500">Connect a wallet (set to devnet) to enable.</p>}
        {tab === "write" && out && <pre className="mt-3 whitespace-pre-wrap break-all font-mono text-xs text-zinc-300">{out}</pre>}
        {tab === "write" && link && <a className="text-sm text-emerald-400 underline" href={link} target="_blank" rel="noopener noreferrer">View on Solana Explorer</a>}
        {tab === "verify" && verify && <pre className={`mt-3 whitespace-pre-wrap break-all font-mono text-xs ${verify.ok ? "text-emerald-400" : "text-red-400"}`}>{verify.text}</pre>}
      </Panel>
    </div>
  );
}
