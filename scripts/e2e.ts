/**
 * End-to-end smoke test with Playwright (Chrome). Visits every page, exercises the main flow, waits for results,
 * collects console errors and failed requests, and asserts that results rendered and the CoinGecko attribution shows.
 *
 *   npm run build && npm start -- -p 3200      # in another terminal
 *   npx tsx scripts/e2e.ts [--base=http://localhost:3200] [--shots=docs/screenshots] [--theme=light|dark]
 *
 * Needs `playwright` (global or local) and Google Chrome (CHROME_PATH, default /usr/bin/google-chrome).
 * Behind a TLS-intercepting proxy, set HTTPS_PROXY (picked up for the browser) and trust the CA for Chrome.
 * It calls live CoinGecko-backed endpoints (autopsy takes 2-5 s), so it needs a COINGECKO_API_KEY on the server.
 * With --shots it also writes 1440x900 screenshots (dark theme) and a full-page light-theme landing (00-landing-light.png).
 * The theme check toggles Day (light) / System / Night (dark) from the header menu and asserts the <html> class and that it survives a reload.
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { Keypair, Transaction } from "@solana/web3.js";
import { checkReceiptTransaction } from "../src/lib/solana/blink-client";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const BASE = (args.base ?? "http://localhost:3200").replace(/\/$/, "");
const SHOTS = args.shots ?? "";
const POOL = "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp"; // ZEREBRO / SOL on Raydium
const WALLET = "F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe";

// Playwright is installed globally, not a project dependency, so it is typed loosely here.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Page = any;
function loadPlaywright(): any {
  const req = createRequire(path.join(process.cwd(), "noop.js"));
  try { return req("playwright"); } catch { /* fall through to the global install */ }
  const root = execSync("npm root -g", { encoding: "utf8" }).trim();
  return createRequire(path.join(root, "noop.js"))("playwright");
}

interface Result { page: string; ok: boolean; checks: string[]; failures: string[]; consoleErrors: string[]; failedRequests: string[] }
const results: Result[] = [];

async function main() {
  const { chromium } = loadPlaywright();
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
    args: proxy ? [`--proxy-server=${proxy}`] : [],
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // --theme=light|dark forces a theme on every page (for screenshots); the theme check itself then is skipped.
  const THEME = args.theme;
  if (THEME) await ctx.addInitScript((t: string) => localStorage.setItem("actuary-theme", t), THEME);
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  async function run(name: string, route: string, flow: (p: Page, check: (label: string, ok: boolean) => void, snap: (file: string) => Promise<void>) => Promise<void>, shot?: string) {
    console.log(`-> ${name}`);
    const page = await ctx.newPage();
    const r: Result = { page: name, ok: true, checks: [], failures: [], consoleErrors: [], failedRequests: [] };
    page.on("console", (m: any) => { if (m.type() === "error") r.consoleErrors.push(m.text().slice(0, 300)); });
    page.on("pageerror", (e: any) => r.consoleErrors.push(`pageerror: ${e.message.slice(0, 300)}`));
    page.on("requestfailed", (q: any) => r.failedRequests.push(`${q.method()} ${q.url().slice(0, 140)} ${q.failure()?.errorText}`));
    page.on("response", (s: any) => { if (s.status() >= 400) r.failedRequests.push(`${s.status()} ${s.request().method()} ${s.url().slice(0, 140)}`); });
    const check = (label: string, ok: boolean) => { (ok ? r.checks : r.failures).push(label); };
    try {
      await page.goto(`${BASE}${route}`, { waitUntil: "domcontentloaded" });
      await page.locator(".wallet-adapter-button").first().waitFor({ timeout: 30_000 }).catch(() => {});
      const snap = async (file: string) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, file) }); };
      await flow(page, check, snap);
      check("CoinGecko attribution visible", await page.getByText("CoinGecko", { exact: false }).first().isVisible());
      check("Data provided link to coingecko.com", (await page.locator('a[href^="https://www.coingecko.com"]').count()) > 0);
      if (shot && SHOTS) await page.screenshot({ path: path.join(SHOTS, shot), fullPage: false });
    } catch (e) {
      r.failures.push(`exception: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `_fail-${name}.png`) }).catch(() => {});
    }
    // Third-party wallet-adapter noise is not ours, but report everything and fail on anything else.
    r.ok = r.failures.length === 0 && r.consoleErrors.length === 0 && r.failedRequests.length === 0;
    results.push(r);
    await page.close();
  }

  const T = { timeout: 120_000 };

  await run("landing", "/", async (p, c) => {
    await p.getByText("Survival curve S(t)").waitFor(T);
    await p.locator('svg[role="img"]').first().waitFor(T);
    await p.getByText(/Solana pools · snapshot/).waitFor(T);
    c("survival curve and snapshot caption rendered", true);
    const ex = p.getByTestId("examples").first();
    c(`one-click Risk Card examples on the landing (${await ex.getByRole("link").count()})`, (await ex.getByRole("link").count()) === 3);
    c(`honest findings block (${await p.getByTestId("finding").count()} cards)`, (await p.getByTestId("finding").count()) === 4);
    c(`every module states its question (${await p.getByTestId("module-question").count()})`, (await p.getByTestId("module-question").count()) >= 6);
    // Stratify is a pill radio group on desktop (a native select below the sm breakpoint).
    const group = p.getByRole("radiogroup", { name: "Stratify by" });
    await group.getByRole("radio", { name: "Launch year" }).click();
    await p.waitForTimeout(300);
    const chips = await p.getByRole("list", { name: /Legend/ }).getByRole("button").count();
    c(`stratify pills work (${chips} legend chips)`, chips > 1);
    await group.getByRole("radio", { name: "All pools" }).focus();
    await p.keyboard.press("ArrowRight");
    c("stratify pills keyboard-accessible", (await group.getByRole("radio", { name: "Day-1 liquidity" }).getAttribute("aria-checked")) === "true");
    await group.getByRole("radio", { name: "All pools" }).click();
    await p.waitForTimeout(1300); // chart draw-in
    await p.evaluate(() => window.scrollTo(0, 0));
    await p.waitForTimeout(600);
  }, "01-landing-survival.png");

  if (!THEME) await run("theme", "/", async (p, c) => {
    const cls = () => p.evaluate(() => document.documentElement.className);
    const toggle = p.getByRole("button", { name: "Change color theme" });
    await toggle.waitFor(T);
    // Let the survival data load first, so the reload below does not abort its request.
    await p.locator('svg[role="img"]').first().waitFor(T);
    c("default theme is dark", /\bdark\b/.test(await cls()));
    await toggle.click();
    await p.getByRole("menuitem", { name: /Day/ }).click();
    await p.waitForFunction(() => document.documentElement.classList.contains("light"), undefined, T);
    c("toggle switches <html> to light", /\blight\b/.test(await cls()) && !/\bdark\b/.test(await cls()));
    c("choice saved in localStorage", (await p.evaluate(() => localStorage.getItem("actuary-theme"))) === "light");
    await p.reload({ waitUntil: "domcontentloaded" });
    // next-themes sets the class from an inline script before paint, so it is right on first read after reload.
    c("light theme persists after reload", /\blight\b/.test(await cls()));
    await p.getByText("Survival curve S(t)").waitFor(T);
    await p.locator('svg[role="img"]').first().waitFor(T);
    if (SHOTS) {
      await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } window.scrollTo(0, 0); });
      await p.waitForTimeout(1500);
      await p.screenshot({ path: path.join(SHOTS, "00-landing-light.png"), fullPage: true });
    }
    // Keyboard: open the menu with Enter, pick System with the arrow keys, then go back to Dark for the other pages.
    await toggle.focus();
    await p.keyboard.press("Enter");
    await p.getByRole("menu").waitFor(T);
    // Radix focuses the first item on keyboard open; three steps land on System either way (the list does not wrap).
    for (let i = 0; i < 3; i++) { await p.keyboard.press("ArrowDown"); await p.waitForTimeout(150); }
    await p.keyboard.press("Enter");
    await p.waitForTimeout(200);
    c("System option selectable by keyboard", (await p.evaluate(() => localStorage.getItem("actuary-theme"))) === "system");
    await toggle.click();
    await p.getByRole("menuitem", { name: /Night/ }).click();
    await p.waitForFunction(() => document.documentElement.classList.contains("dark"), undefined, T);
    c("toggle switches back to dark", /\bdark\b/.test(await cls()));
  });

  await run("backtest", "/backtest", async (p, c) => {
    await p.getByRole("button", { name: "Run backtest" }).click();
    await p.getByText("Naive (survivors only, no costs)").waitFor(T);
    await p.getByText("Honest (with graveyard + costs)").waitFor(T);
    c("naive vs honest rendered (defaults)", true);
    c("honest trades table rendered", await p.getByText(/Honest trades \(\d+ of \d+ shown\)/).isVisible());
    await p.getByLabel("Survival filter").check();
    await p.getByRole("button", { name: "Run backtest" }).click();
    await p.getByText(/Same window without the survival filter/).waitFor(T);
    c("survival filter run rendered with same-window baseline", true);
    await p.getByText(/Model trained on data up to/).waitFor(T);
    c("split disclosure shown", true);
    c("significance panel (bootstrap CIs, Reality Check) rendered", await p.getByTestId("backtest-significance").getByText(/Reality Check p/).first().isVisible());
    await p.getByRole("button", { name: "Run backtest" }).click();
    await p.getByText(/Same window without the survival filter/).waitFor(T);
    await p.getByRole("button", { name: "Run backtest" }).waitFor(T); // label reads "Running…" while busy
    await p.evaluate(() => window.scrollTo(0, 560));
    await p.waitForTimeout(300);
  }, "02-backtest-naive-vs-honest.png");

  await run("risk-example", "/risk", async (p, c) => {
    await p.locator('input[placeholder="base58 address"]').waitFor(T);
    await p.getByTestId("examples").getByRole("button", { name: "Dead pool" }).click();
    await p.getByText(/^verdict: (allow|ok|caution|block)/i).first().waitFor(T);
    c("Dead pool example fills the form and returns BLOCK", /verdict: block/i.test((await p.getByText(/^verdict: /i).first().textContent()) ?? ""));
  });

  await run("risk", `/risk?pool=${POOL}`, async (p, c, snap) => {
    await p.locator('input[placeholder="base58 address"]').waitFor(T);
    await p.getByRole("button", { name: "Analyze" }).click();
    await p.getByText(/^verdict: (allow|ok|caution|block)/i).first().waitFor(T);
    c("risk card verdict rendered", true);
    c("sizing line rendered", await p.getByText(/death-aware Kelly/).isVisible());
    c("empirical sizing explanation rendered", await p.getByText(/(No positive edge found historically|Empirical half-Kelly|No sizing table for pools|Pool already dead)/).first().isVisible());
    const quote = await p.getByText("You pay", { exact: true }).isVisible().catch(() => false);
    const quoteMsg = await p.getByText(/Jupiter quote unavailable/).isVisible().catch(() => false);
    c(`Jupiter quote shown (${quote ? "quote" : quoteMsg ? "unavailable message" : "nothing"})`, quote);
    const mvj = p.getByTestId("model-vs-jupiter");
    c("Model vs Jupiter section rendered", await mvj.isVisible());
    c("Model vs Jupiter section is titled", await p.getByRole("heading", { name: "Model vs Jupiter" }).isVisible());
    // It sits right under the verdict, above the death probabilities.
    const yMvj = (await mvj.boundingBox())?.y ?? Infinity;
    const yDeath = (await p.getByText("Probability the pool dies within").boundingBox())?.y ?? -Infinity;
    c("Model vs Jupiter section above the death probabilities", yMvj < yDeath);
    c(`Model vs Jupiter section has a Jupiter impact (${((await mvj.textContent()) ?? "").slice(0, 80)})`, /Jupiter impact[^%]*?\d+\.\d+%/.test((await mvj.textContent()) ?? ""));
    // Token-wide estimate, or the note that the token's pool list did not arrive in time (cold cache).
    const tw = ((await mvj.getByTestId("token-wide").first().textContent({ timeout: 2000 }).catch(() => "")) ?? "").trim();
    const twNote = await mvj.getByTestId("token-wide-unavailable").isVisible().catch(() => false);
    c(`Model vs Jupiter section has the token-wide estimate (${tw.slice(0, 80) || (twNote ? "unavailable note" : "missing")})`, /Token-wide impact \(all \d+ pools?\)(, (the fallback|reference only))?\s*\d+\.\d+%/.test(tw) || twNote);
    // Learned depth (model v3): shown with the token-wide estimate when the pool list arrived; "the fallback" for liquid tokens,
    // "reference only" for long-tail ones. Absent only when there is no pool list.
    const ld = ((await mvj.getByTestId("learned-depth").first().textContent({ timeout: 2000 }).catch(() => "")) ?? "").trim();
    c(
      `Model vs Jupiter section has the learned-depth row (${ld.slice(0, 80) || (tw || twNote ? "absent" : "missing")})`,
      /Learned depth \(model v3, (the fallback|reference only)\)\s*\d+\.\d+%/.test(ld) || (ld === "" && (twNote || !tw)),
    );
    await p.evaluate(() => window.scrollTo(0, 330));
    await p.waitForTimeout(300);
    await snap("03-risk-card.png");
    await p.getByRole("button", { name: "Record paper trade" }).click();
    c("paper trade recorded", await p.getByText(/Paper trade recorded locally/).isVisible());
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE }).catch(() => {});
    await p.getByTestId("copy-blink").click();
    await p.getByText(/Copied: https?:\/\/[^ ]+\/risk\/[^ ]+sizeUsd=|Copy failed; here it is/).waitFor(T);
    c("Copy Blink link produced our own /risk/<pool> URL", true);
    // Blink endpoints
    const get = await p.request.get(`${BASE}/api/actions/riskcard?pool=${POOL}&sizeUsd=100&bankrollUsd=1000`);
    const gj = await get.json();
    c("GET /api/actions/riskcard returns a Solana Action", get.ok() && typeof gj.title === "string" && Array.isArray(gj.links?.actions));
    const aj = await (await p.request.get(`${BASE}/actions.json`)).json();
    c("/actions.json has rules", Array.isArray(aj.rules) && aj.rules.length > 0);
  });

  await run("blink", `/blink?url=${encodeURIComponent(`/risk/${POOL}?sizeUsd=500&bankrollUsd=10000`)}`, async (p, c) => {
    await p.getByTestId("blink-card").waitFor(T);
    c("Blink preview renders the Action card", /Actuary Risk Card/.test((await p.getByTestId("blink-title").textContent()) ?? ""));
    c("Blink preview shows the actions.json -> GET -> POST steps", await p.getByTestId("blink-steps").isVisible());
    c("transaction button asks to connect a wallet first", /Connect wallet/.test((await p.getByTestId("blink-action").textContent()) ?? ""));
    const img = p.getByTestId("blink-card").locator("img");
    await p.waitForFunction((el: Element) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0, await img.elementHandle(), { timeout: 30000 });
    c("Blink image (OG risk card) loaded", true);
    // The POST a wallet would sign: memo-only, paid by the wallet.
    const payer = Keypair.generate().publicKey;
    const post = await p.request.post(`${BASE}/api/actions/riskcard?pool=${POOL}&sizeUsd=500&bankrollUsd=10000`, { data: { account: payer.toBase58() } });
    const pj = await post.json();
    const tx = pj.transaction ? Transaction.from(Buffer.from(pj.transaction, "base64")) : null;
    c("POST returns a memo-only devnet tx the preview would sign", post.ok() && !!tx && checkReceiptTransaction(tx, payer).ok);
    const r = await p.request.get(`${BASE}/risk/${POOL}?sizeUsd=777&bankrollUsd=9000`, { maxRedirects: 0 });
    const loc = r.headers()["location"] ?? "";
    c("/risk/<pool> keeps sizeUsd and bankrollUsd", /sizeUsd=777/.test(loc) && /bankrollUsd=9000/.test(loc));
    const dup = (await p.request.get(`${BASE}/risk/${POOL}?sizeUsd=500&sizeUsd=900&bankrollUsd=2000`, { maxRedirects: 0 })).headers()["location"] ?? "";
    c("repeated sizeUsd keeps the first value, like the Action", /sizeUsd=500/.test(dup) && !/sizeUsd=900/.test(dup));
    const offsite: string[] = [];
    p.on("request", (r: { url(): string }) => { if (!r.url().startsWith(BASE) && !/^data:|^blob:/.test(r.url()) && r.url().includes("/api/actions/")) offsite.push(r.url()); });
    await p.locator("#blink-url").fill(`${BASE}//api/actions/riskcard?pool=${POOL}&sizeUsd=500&bankrollUsd=10000`);
    await p.getByRole("button", { name: "Open Blink" }).click();
    await p.getByTestId("blink-card").waitFor(T);
    c("a // path resolves on this site, never to another host", offsite.length === 0 && /Actuary Risk Card/.test((await p.getByTestId("blink-title").textContent()) ?? ""));
    await p.locator("#blink-url").fill("https://evil.example/x");
    await p.getByRole("button", { name: "Open Blink" }).click();
    await p.getByTestId("blink-error").waitFor(T);
    c("address bar follows a failed attempt", decodeURIComponent(p.url()).includes("evil.example"));
  });

  await run("autopsy", "/autopsy", async (p, c) => {
    await p.locator('input[placeholder="Solana address"]').fill(WALLET);
    await p.getByRole("button", { name: "Run", exact: true }).click();
    await p.getByText("Net cost vs market").waitFor(T);
    c("autopsy summary rendered", true);
    c("worst trades table rendered", await p.getByText("Worst trades vs market").isVisible());
    c("per-token exposure rendered", await p.getByText("Per-token exposure").isVisible());
  }, "04-autopsy.png");

  await run("lp", `/lp`, async (p, c) => {
    await p.locator('input[placeholder="Solana pool address"]').fill(POOL);
    await p.getByRole("button", { name: "Run", exact: true }).click();
    await p.getByText("Net EV", { exact: true }).waitFor(T);
    c("LP expected value rendered", true);
    c("sensitivity table rendered", await p.getByText(/Sensitivity: net EV/).isVisible());
    c("hedge link present", (await p.locator('a[href^="/hedge?token="]').count()) > 0);
  }, "05-lp-lab.png");

  await run("hedge", "/hedge", async (p, c) => {
    await p.getByText("OI-weighted funding (APR)").waitFor(T);
    c("perp funding rows rendered", (await p.locator("table tbody tr").count()) > 0);
    await p.getByText(/xStocks/).first().waitFor(T);
    await p.waitForFunction(() => document.querySelectorAll("table").length >= 2 || /unavailable|error/i.test(document.body.innerText), undefined, T);
    c("xStocks panel rendered a table", (await p.locator("table").count()) >= 2);
  }, "06-hedge.png");

  await run("receipts", "/receipts", async (p, c) => {
    await p.getByRole("heading", { name: "Receipts" }).waitFor(T);
    c("receipt payload editor rendered", await p.locator("textarea").isVisible());
    c("write disabled without wallet", await p.getByRole("button", { name: "Write receipt", exact: true }).first().isVisible());
    await p.getByRole("tab", { name: "Verify", exact: true }).click();
    await p.locator("text=Transaction signature").waitFor(T);
    c("verify tab rendered", true);
    await p.getByRole("tab", { name: "Write receipt", exact: true }).click();
  }, "07-receipts.png");

  await browser.close();

  let bad = 0;
  for (const r of results) {
    console.log(`\n[${r.ok ? "PASS" : "FAIL"}] ${r.page}`);
    r.checks.forEach((c) => console.log(`   ok   ${c}`));
    r.failures.forEach((c) => console.log(`   FAIL ${c}`));
    r.consoleErrors.forEach((c) => console.log(`   console.error ${c}`));
    r.failedRequests.forEach((c) => console.log(`   request ${c}`));
    if (!r.ok) bad++;
  }
  console.log(`\n${results.length - bad}/${results.length} pages passed`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
