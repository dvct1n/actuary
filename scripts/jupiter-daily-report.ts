/**
 * Merge the daily benchmark records (data/benchmarks/daily/<date>.json, written by scripts/jupiter-daily.ts) into a summary
 * table per day and pooled over days, and write it into docs/METHODOLOGY.md between the markers
 * <!-- daily-benchmark:start --> and <!-- daily-benchmark:end --> (section "Out-of-sample over days").
 *
 *   npx tsx scripts/jupiter-daily-report.ts [--daily-dir=data/benchmarks/daily] [--extra=<staged record.json>,...]
 *        [--methodology=docs/METHODOLOGY.md] [--out=<file to write; default: the methodology file itself>]
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderDailyMarkdown, replaceBetweenMarkers, type DailyRecord } from "../src/lib/bench/daily";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const ROOT = process.cwd();
const DIR = args["daily-dir"] ?? path.join(ROOT, "data", "benchmarks", "daily");
const DOC = args.methodology ?? path.join(ROOT, "docs", "METHODOLOGY.md");
const OUT = args.out ?? DOC;
const DATED = /^\d{4}-\d{2}-\d{2}\.json$/;

async function main() {
  const byDate = new Map<string, DailyRecord>();
  for (const f of (await readdir(DIR).catch(() => [] as string[])).filter((f) => DATED.test(f)).sort())
    byDate.set(f.slice(0, 10), JSON.parse(await readFile(path.join(DIR, f), "utf8")) as DailyRecord);
  // Staged records (not yet in the repo) replace a committed record of the same date.
  for (const f of (args.extra ?? "").split(",").filter(Boolean)) {
    const r = JSON.parse(await readFile(f, "utf8")) as DailyRecord;
    byDate.set(r.date, r);
  }
  const records = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const r of records) if (!r.metrics?.some((g) => g.group === "all")) throw new Error(`record ${r.date}: no "all" group`);
  const md = renderDailyMarkdown(records);
  const doc = await readFile(DOC, "utf8");
  await writeFile(OUT, replaceBetweenMarkers(doc, md));
  console.log(`daily report: ${records.length} day(s) -> ${path.relative(ROOT, OUT) || OUT}`);
  console.log(md);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
