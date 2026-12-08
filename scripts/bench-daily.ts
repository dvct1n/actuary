/**
 * `npm run bench:daily`: the unattended daily benchmark in one command.
 *
 *   1. scripts/jupiter-daily.ts       re-quotes the fixed panel and scores the frozen models (output staged in a temp dir),
 *   2. scripts/jupiter-daily-report.ts merges every daily record (committed + staged) into the METHODOLOGY table (staged),
 *   3. vitest on the benchmark code (src/lib/bench) against the staged record,
 *   4. only then installs the staged files into the repo, together (temp files in the destination folders, renamed into
 *      place, rolled back on any error: scripts/lib/atomic-install.ts): data/benchmarks/daily/<date>.json,
 *      docs/METHODOLOGY.md and, on the first run, the per-token D_eff baseline (data/cache/daily/, git-ignored).
 * Any failing step exits non-zero and leaves the repo unchanged. A record that already exists for the date is not
 * overwritten unless --force=1. Options: --date=YYYY-MM-DD --scratch=<dir> (Jupiter / CoinGecko same-day cache, raw quotes).
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installAtomically } from "./lib/atomic-install";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const ROOT = process.cwd();
const DATE = args.date ?? new Date().toISOString().slice(0, 10);
const exists = (p: string) => stat(p).then(() => true, () => false);

function step(name: string, cmd: string, argv: string[], env: Record<string, string> = {}) {
  const t0 = Date.now();
  console.log(`\n== ${name}: ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1", ...env } });
  if (r.status !== 0) throw new Error(`${name} failed (exit ${r.status ?? r.signal})`);
  console.log(`== ${name}: ok (${Math.round((Date.now() - t0) / 1000)} s)`);
}

async function main() {
  const t0 = Date.now();
  const record = path.join(ROOT, "data", "benchmarks", "daily", `${DATE}.json`);
  if ((await exists(record)) && !args.force) throw new Error(`${path.relative(ROOT, record)} exists (pass --force=1 to re-run the day)`);
  const stage = await mkdtemp(path.join(os.tmpdir(), `bench-daily-${DATE}-`));
  try {
    const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
    step("quote + score", tsx, ["scripts/jupiter-daily.ts", `--date=${DATE}`, `--out-dir=${stage}`, ...(args.scratch ? [`--scratch=${args.scratch}`] : [])]);
    const staged = path.join(stage, `${DATE}.json`);
    const doc = path.join(stage, "METHODOLOGY.md");
    step("report", tsx, ["scripts/jupiter-daily-report.ts", `--extra=${staged}`, `--out=${doc}`]);
    step("tests", path.join(ROOT, "node_modules", ".bin", "vitest"), ["run", "src/lib/bench"], { DAILY_STAGED_RECORD: staged, DAILY_STAGED_DOC: doc });
    // Every step passed: install the staged files together (temp files in the destination folders, then renames;
    // rolled back if any step fails, so the record and METHODOLOGY never get out of step).
    const base = path.join(stage, "deff-day1.json");
    const baseDest = path.join(ROOT, "data", "cache", "daily", "deff-day1.json");
    await installAtomically([
      { src: staged, dest: record },
      { src: doc, dest: path.join(ROOT, "docs", "METHODOLOGY.md") },
      ...((await exists(base)) && !(await exists(baseDest)) ? [{ src: base, dest: baseDest }] : []),
    ]);
    console.log(`\nbench:daily ${DATE}: wrote ${path.relative(ROOT, record)} and docs/METHODOLOGY.md in ${Math.round((Date.now() - t0) / 1000)} s`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`bench:daily FAILED, repo unchanged: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
