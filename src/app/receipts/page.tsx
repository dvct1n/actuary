"use client";
import { useEffect, useMemo, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { CircleCheck, Droplet, ExternalLink, FileCheck2, OctagonX, PenLine, ReceiptText, TriangleAlert, Wallet } from "lucide-react";
import { toast } from "sonner";
import { Panel } from "@/components/Attribution";
import { ActionButton, FormField, PageHeader } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { CLUSTER, explorerTx } from "@/lib/solana/config";
import { takeReceiptDraft } from "@/lib/solana/receipt-draft";
import { buildReceiptTx, fetchMemo, hashPayload, memoText, parseMemo } from "@/lib/solana/receipt-client";

const SAMPLE = JSON.stringify({ kind: "riskcard", params: { pool: "example", sizeUsd: 100 }, dataVersion: "example", modelVersion: "example", result: {}, createdAt: 1700000000 }, null, 2);

export default function ReceiptsPage() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [tab, setTab] = useState<"write" | "verify">("write");
  const [json, setJson] = useState(SAMPLE);
  const [prefilled, setPrefilled] = useState(false);
  const [sig, setSig] = useState("");
  useEffect(() => { const d = takeReceiptDraft(); if (d) { setJson(d); setPrefilled(true); } }, []);
  const [out, setOut] = useState<{ ok: boolean; text: string } | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [verify, setVerify] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const jsonErr = useMemo(() => { try { JSON.parse(json); return null; } catch (e) { return `Invalid JSON: ${e instanceof Error ? e.message : e}`; } }, [json]);
  const kind = useMemo(() => { try { return String(JSON.parse(json).kind ?? "riskcard"); } catch { return null; } }, [json]);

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
      setOut({ ok: true, text: `${memoText(kind, hash)}\nsignature: ${s}` });
      setLink(explorerTx(s));
      toast.success("Receipt anchored on Solana", { description: `${CLUSTER} memo confirmed.` });
    } catch (e) { setOut({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    setBusy(false);
  }
  async function airdrop() {
    if (!publicKey) return setOut({ ok: false, text: "Connect a wallet first" });
    try {
      const s = await connection.requestAirdrop(publicKey, LAMPORTS_PER_SOL);
      setOut({ ok: true, text: `Airdrop requested: ${s}` });
      toast.success("Devnet airdrop requested");
    } catch (e) { setOut({ ok: false, text: `Airdrop failed (devnet faucet is rate limited): ${e instanceof Error ? e.message : e}` }); }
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
      <PageHeader
        icon={ReceiptText}
        title="Receipts"
        description={`Hash a result (sha256 of canonical JSON) and anchor it on Solana ${CLUSTER} through the Memo program, so anyone can later verify the numbers were not edited.`}
      />
      <Tabs value={tab} onValueChange={(v) => setTab(v as "write" | "verify")} className="gap-4">
        <TabsList>
          <TabsTrigger value="write" className="px-3"><PenLine aria-hidden />Write receipt</TabsTrigger>
          <TabsTrigger value="verify" className="px-3"><FileCheck2 aria-hidden />Verify</TabsTrigger>
        </TabsList>

        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
          <Panel
            title="ReceiptPayload"
            description="The exact JSON that gets hashed. Results from other pages arrive here prefilled."
            actions={
              <div className="flex items-center gap-2">
                {prefilled && <Badge variant="success" className="rounded-md"><CircleCheck aria-hidden />prefilled</Badge>}
                {kind && <Badge variant="outline" className="num rounded-md">kind: {kind}</Badge>}
              </div>
            }
          >
            <FormField id="payload" label="ReceiptPayload JSON" error={jsonErr}>
              <Textarea
                id="payload"
                rows={16}
                value={json}
                onChange={(e) => setJson(e.target.value)}
                spellCheck={false}
                aria-invalid={!!jsonErr}
                className="num field-sizing-fixed h-80 resize-y text-xs leading-relaxed md:text-xs"
              />
            </FormField>
          </Panel>

          <TabsContent value="write" className="mt-0">
            <Panel title="Write receipt" attribution={false} description={`Signs one Memo transaction on ${CLUSTER}.`}>
              <div className="space-y-3">
                {!publicKey && (
                  <Alert variant="info">
                    <Wallet aria-hidden />
                    <AlertDescription className="text-xs text-foreground/85">Connect a wallet (set to devnet) to enable.</AlertDescription>
                  </Alert>
                )}
                <div className="flex flex-col gap-2">
                  <ActionButton size="lg" busy={busy} busyLabel="Writing…" disabled={!publicKey || !!jsonErr} onClick={write} icon={PenLine}>Write receipt</ActionButton>
                  <Button variant="outline" disabled={!publicKey} onClick={airdrop}><Droplet aria-hidden />Request devnet airdrop (1 SOL)</Button>
                </div>
                {out && (
                  <Alert variant={out.ok ? "success" : "destructive"}>
                    {out.ok ? <CircleCheck aria-hidden /> : <TriangleAlert aria-hidden />}
                    <AlertTitle>{out.ok ? (link ? "Receipt written" : "Done") : "Failed"}</AlertTitle>
                    <AlertDescription>
                      <pre className="num text-[11px] whitespace-pre-wrap break-all">{out.text}</pre>
                      {link && (
                        <a className="mt-2 inline-flex items-center gap-1 text-sm text-primary" href={link} target="_blank" rel="noopener noreferrer">
                          View on Solana Explorer<ExternalLink className="size-3.5" aria-hidden />
                        </a>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            </Panel>
          </TabsContent>

          <TabsContent value="verify" className="mt-0">
            <Panel title="Verify receipt" attribution={false} description="Recomputes the hash of the JSON and compares it with the memo onchain.">
              <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (sig && !busy) doVerify(); }}>
                <FormField id="sig" label="Transaction signature" hint={`A ${CLUSTER} transaction that carries an actuary:v1 memo.`}>
                  <Input id="sig" className="num" value={sig} onChange={(e) => setSig(e.target.value)} autoComplete="off" spellCheck={false} />
                </FormField>
                <ActionButton type="submit" size="lg" className="w-full" busy={busy} busyLabel="Verifying…" disabled={!sig || !!jsonErr} icon={FileCheck2}>Verify</ActionButton>
                {verify && (
                  <Alert variant={verify.ok ? "success" : "destructive"}>
                    {verify.ok ? <CircleCheck aria-hidden /> : <OctagonX aria-hidden />}
                    <AlertTitle>{verify.ok ? "Hashes match" : verify.text.startsWith("MISMATCH") ? "Hashes do not match" : "Could not verify"}</AlertTitle>
                    <AlertDescription><pre className="num text-[11px] whitespace-pre-wrap break-all">{verify.text}</pre></AlertDescription>
                  </Alert>
                )}
              </form>
            </Panel>
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
