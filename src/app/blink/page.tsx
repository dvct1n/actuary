"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { Buffer } from "buffer";
import { Transaction } from "@solana/web3.js";
import { CircleCheck, ExternalLink, FileCheck2, Link2, PenLine, ShieldCheck, TriangleAlert, Wallet, Zap } from "lucide-react";
import { toast } from "sonner";
import type { ActionGetResponse, LinkedAction } from "@solana/actions";
import { Panel } from "@/components/Attribution";
import { ActionButton, FormField, MetaLine, PageHeader } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { CLUSTER, DEVNET_GENESIS_HASH, explorerTx } from "@/lib/solana/config";
import { checkReceiptTransaction, describeError, isUserRejection, resolveActionUrl, memoOf, parseBlinkInput, type ActionsRule } from "@/lib/solana/blink-client";
import { RISK_EXAMPLES, EXAMPLE_BANKROLL_USD, EXAMPLE_SIZE_USD } from "@/lib/examples";

interface Loaded {
  pageUrl: string;
  apiUrl: string;
  rule: string | null;
  action: ActionGetResponse;
}
type Done = { signature: string; memo: string; message?: string; verifyPath?: string };
/** The wallet signed and sent, but confirmation failed or the transaction failed on-chain: show the signature, never "Not signed". */
type Sent = { signature: string; reason: string; failedOnChain: boolean; verifyPath?: string };

function defaultInput(): string {
  const ok = RISK_EXAMPLES.find((e) => /healthy/i.test(e.label)) ?? RISK_EXAMPLES[0];
  return `/risk/${ok.address}?sizeUsd=${EXAMPLE_SIZE_USD}&bankrollUsd=${EXAMPLE_BANKROLL_USD}`;
}

async function readError(res: Response): Promise<string> {
  try { const j = await res.json(); return j?.message || j?.error || `HTTP ${res.status}`; } catch { return `HTTP ${res.status}`; }
}

export default function BlinkPreviewPage() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const { setVisible } = useWalletModal();
  const [input, setInput] = useState("");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [signing, setSigning] = useState<string | null>(null);
  const [txErr, setTxErr] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  // Each load gets a number; only the latest one may update the screen (a slow earlier load never overwrites a later attempt).
  const loadSeq = useRef(0);

  const load = useCallback(async (raw: string) => {
    const seq = ++loadSeq.current;
    const current = () => seq === loadSeq.current;
    setLoading(true); setLoadErr(null); setLoaded(null); setDone(null); setSent(null); setTxErr(null);
    // The address bar always names the link being tried, so a reload or share shows this attempt (even a failed one).
    window.history.replaceState(null, "", `/blink?url=${encodeURIComponent(raw.trim())}`);
    try {
      const origin = window.location.origin;
      const p = parseBlinkInput(raw, origin);
      if ("error" in p) throw new Error(p.error);
      // Step 1, as a Blink client does it: read the site's actions.json and map the page URL to its Action API.
      const rj = await fetch(`${origin}/actions.json`);
      if (!rj.ok) throw new Error(`Could not read actions.json (${rj.status}).`);
      const rules = ((await rj.json()) as { rules?: ActionsRule[] }).rules ?? [];
      const resolved = resolveActionUrl(p.url, rules, origin);
      if ("error" in resolved) throw new Error(resolved.error);
      const { api, rule } = resolved;
      // Step 2: GET the Action (title, description, image and buttons).
      const res = await fetch(api.toString(), { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(await readError(res));
      const action = (await res.json()) as ActionGetResponse;
      if (action.type !== "action" || !action.title) throw new Error("The Action response is not a valid Solana Action.");
      if (!current()) return;
      setLoaded({ pageUrl: p.url.toString(), apiUrl: api.toString(), rule, action });
      const shown = `${p.url.pathname}${p.url.search}`;
      window.history.replaceState(null, "", `/blink?url=${encodeURIComponent(shown)}`);
    } catch (e) {
      if (current()) setLoadErr(describeError(e));
    } finally {
      if (current()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("url");
    const first = q || defaultInput();
    setInput(first);
    void load(first);
  }, [load]);

  async function runTransaction(a: LinkedAction) {
    if (!loaded) return;
    setTxErr(null); setDone(null); setSent(null);
    if (!publicKey) { setVisible(true); return; }
    setSigning(a.href);
    try {
      if (CLUSTER !== "devnet") throw new Error("This preview only signs on devnet.");
      const href = new URL(a.href, loaded.apiUrl);
      if (href.origin !== window.location.origin) throw new Error("The Action points to another site; refusing to sign.");
      // Step 3: POST the wallet address; the Action answers with an unsigned transaction.
      const res = await fetch(href.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ account: publicKey.toBase58() }),
      });
      if (!res.ok) throw new Error(await readError(res));
      const body = (await res.json()) as { transaction?: string; message?: string; receipt?: { verifyUrl?: string } };
      if (!body.transaction) throw new Error("The Action did not return a transaction.");
      const tx = Transaction.from(Buffer.from(body.transaction, "base64"));
      // Step 4: check the transaction is only a memo paid by this wallet, and that the RPC is really devnet.
      const chk = checkReceiptTransaction(tx, publicKey);
      if (!chk.ok) throw new Error(chk.error);
      let genesis: string;
      try { genesis = await connection.getGenesisHash(); } catch { throw new Error("Could not reach the Solana RPC to confirm it is devnet. Try again."); }
      if (genesis !== DEVNET_GENESIS_HASH) throw new Error("The configured RPC is not Solana devnet; refusing to sign.");
      // Step 5: the wallet signs and sends.
      let signature: string;
      try {
        signature = await sendTransaction(tx, connection);
      } catch (we) {
        // Only the wallet's own rejection (code 4001 / "User rejected ...") means the user cancelled.
        throw new Error(isUserRejection(we) ? "You cancelled the signature in the wallet." : `The wallet could not sign or send: ${we instanceof Error ? `${we.name}: ${we.message}` : describeError(we)}`);
      }
      let verifyPath: string | undefined;
      if (body.receipt?.verifyUrl) {
        try { const v = new URL(body.receipt.verifyUrl); v.searchParams.set("sig", signature); verifyPath = `${v.pathname}${v.search}${v.hash}`; } catch { /* no link */ }
      }
      // From here the transaction is signed and sent: failures are "sent, not confirmed", with the signature.
      try {
        const bh = await connection.getLatestBlockhash();
        const conf = await connection.confirmTransaction({ signature, ...bh }, "confirmed");
        if (conf.value.err) {
          setSent({ signature, reason: `The transaction failed on-chain: ${describeError(conf.value.err)}`, failedOnChain: true });
          return;
        }
      } catch (ce) {
        // web3.js rethrows an on-chain TransactionError as a plain object (e.g. {InstructionError: ...}); RPC and timeout failures are Errors.
        const onChain = !!ce && typeof ce === "object" && !(ce instanceof Error);
        if (onChain) { setSent({ signature, reason: `The transaction failed on-chain: ${describeError(ce)}`, failedOnChain: true }); return; }
        setSent({ signature, reason: describeError(ce), failedOnChain: false, verifyPath });
        return;
      }
      setDone({ signature, memo: memoOf(tx) ?? "", message: body.message, verifyPath });
      toast.success("Receipt written on devnet", { description: "Signed through the Blink." });
    } catch (e) {
      setTxErr(describeError(e));
    } finally {
      setSigning(null);
    }
  }

  const a = loaded?.action;
  const actions = a?.links?.actions ?? [];
  const host = loaded ? new URL(loaded.pageUrl).host : "";

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Zap}
        title="Blink preview"
        description="Open an Actuary Blink the way a wallet or X client does: read actions.json, fetch the Solana Action, show its card, and sign the devnet receipt with your own wallet. No third-party site involved."
      />

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_420px]">
        <div className="space-y-4">
          <Panel title="Blink link" attribution={false} description="Paste a /risk/<pool> link, an Action URL, or a dial.to link to one of Actuary's Blinks.">
            <form
              className="flex flex-col gap-3 sm:flex-row sm:items-end"
              onSubmit={(e) => { e.preventDefault(); void load(input); }}
            >
              <FormField id="blink-url" label="Link" className="min-w-0 flex-1">
                <Input id="blink-url" value={input} onChange={(e) => setInput(e.target.value)} className="num text-xs" spellCheck={false} />
              </FormField>
              <ActionButton type="submit" busy={loading} busyLabel="Loading" icon={Link2}>Open Blink</ActionButton>
            </form>
            {loaded && (
              <ol className="mt-4 space-y-1.5 text-xs text-muted-foreground" data-testid="blink-steps">
                <li><span className="font-semibold text-foreground/90">1. actions.json</span> rule <span className="num text-foreground/90">{loaded.rule ?? "?"}</span> maps the link to the Action.</li>
                <li className="break-all"><span className="font-semibold text-foreground/90">2. GET</span> <span className="num">{new URL(loaded.apiUrl).pathname + new URL(loaded.apiUrl).search}</span></li>
                <li><span className="font-semibold text-foreground/90">3. POST</span> your wallet address; the Action returns an unsigned devnet transaction.</li>
                <li><span className="font-semibold text-foreground/90">4. Check</span> it only holds a Memo paid by your wallet, then your wallet signs it.</li>
              </ol>
            )}
          </Panel>

          {done && (
            <Alert data-testid="blink-done" className="border-success/40">
              <CircleCheck aria-hidden />
              <AlertTitle>Receipt written on {CLUSTER}</AlertTitle>
              <AlertDescription className="space-y-2 text-foreground/90">
                {done.message && <p className="text-xs leading-relaxed break-words">{done.message.replace(/ Verify it with this exact payload: \S+$/, "")}</p>}
                <MetaLine>memo: {done.memo}</MetaLine>
                <MetaLine>signature: {done.signature}</MetaLine>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button asChild variant="outline" size="sm"><a href={explorerTx(done.signature)} target="_blank" rel="noreferrer"><ExternalLink aria-hidden />Solana Explorer</a></Button>
                  {done.verifyPath && <Button asChild variant="outline" size="sm"><a href={done.verifyPath}><FileCheck2 aria-hidden />Verify on Receipts</a></Button>}
                </div>
              </AlertDescription>
            </Alert>
          )}
          {sent && (
            <Alert data-testid="blink-sent" className="border-warning/40">
              <TriangleAlert aria-hidden />
              <AlertTitle>{sent.failedOnChain ? "Sent, but the transaction failed on-chain" : "Sent, not confirmed yet"}</AlertTitle>
              <AlertDescription className="space-y-2 text-foreground/90">
                <p className="text-xs leading-relaxed break-words">
                  {sent.failedOnChain
                    ? `Your wallet signed and sent it, but it did not succeed, so no receipt was written. ${sent.reason}`
                    : `Your wallet signed and sent it, but confirmation did not come back (${sent.reason}). It may still land: check the Explorer before trying again, so you do not write a second receipt.`}
                </p>
                <MetaLine>signature: {sent.signature}</MetaLine>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button asChild variant="outline" size="sm"><a href={explorerTx(sent.signature)} target="_blank" rel="noreferrer"><ExternalLink aria-hidden />Solana Explorer</a></Button>
                  {sent.verifyPath && <Button asChild variant="outline" size="sm"><a href={sent.verifyPath}><FileCheck2 aria-hidden />Verify on Receipts</a></Button>}
                </div>
              </AlertDescription>
            </Alert>
          )}
          {txErr && (
            <Alert variant="destructive" data-testid="blink-tx-error">
              <TriangleAlert aria-hidden />
              <AlertTitle>Not signed</AlertTitle>
              <AlertDescription>{txErr}</AlertDescription>
            </Alert>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">
            Why this page exists: Blink clients come and go (Phantom has dropped Blink support, and dial.to can be down), but a Blink is just
            a public Solana Actions API. This page is a minimal client for it, limited to this site and to devnet memo receipts.
          </p>
        </div>

        <div aria-live="polite">
          {loading && (
            <div className="space-y-3 rounded-3xl border bg-card p-4">
              <Skeleton className="aspect-[1200/630] w-full rounded-2xl" />
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-16 w-full" />
            </div>
          )}
          {loadErr && (
            <Alert variant="destructive" data-testid="blink-error">
              <TriangleAlert aria-hidden />
              <AlertTitle>Could not open this Blink</AlertTitle>
              <AlertDescription>{loadErr}</AlertDescription>
            </Alert>
          )}
          {a && (
            <article className="overflow-hidden rounded-3xl border bg-card shadow-sm" data-testid="blink-card">
              {/* eslint-disable-next-line @next/next/no-img-element -- dynamic OG image from the Action, as a Blink client shows it */}
              <img src={a.icon} alt={`Risk card image: ${a.title}`} className="aspect-[1200/630] w-full bg-muted object-cover" />
              <div className="space-y-3 p-4">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <ShieldCheck className="size-3.5 text-success" aria-hidden />
                  <span className="num">{host}</span>
                  <span>· same-site Action · {CLUSTER}</span>
                </div>
                <h2 className="text-base font-bold tracking-tight text-foreground" data-testid="blink-title">{a.title}</h2>
                <p className="text-xs leading-relaxed whitespace-pre-line text-foreground/85">{a.description}</p>
                <div className="flex flex-col gap-2">
                  {actions.map((l) =>
                    l.type === "external-link" ? (
                      <Button key={l.href} asChild variant="outline"><a href={l.href} target="_blank" rel="noreferrer"><ExternalLink aria-hidden />{l.label}</a></Button>
                    ) : (
                      <ActionButton
                        key={l.href}
                        data-testid="blink-action"
                        busy={signing === l.href}
                        busyLabel="Waiting for wallet"
                        disabled={!!signing || a.disabled}
                        icon={publicKey ? PenLine : Wallet}
                        onClick={() => void runTransaction(l)}
                      >
                        {publicKey ? l.label : `Connect wallet to ${l.label.charAt(0).toLowerCase()}${l.label.slice(1)}`}
                      </ActionButton>
                    ),
                  )}
                </div>
                {a.error?.message && <p className="text-xs text-danger">{a.error.message}</p>}
              </div>
            </article>
          )}
        </div>
      </div>
    </div>
  );
}
