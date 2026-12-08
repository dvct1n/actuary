import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installAtomically } from "../atomic-install";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "atomic-install-"));
  await mkdir(path.join(dir, "stage"));
  await mkdir(path.join(dir, "repo", "docs"), { recursive: true });
  await writeFile(path.join(dir, "stage", "rec.json"), "new record");
  await writeFile(path.join(dir, "stage", "M.md"), "new doc");
  await writeFile(path.join(dir, "repo", "docs", "M.md"), "old doc");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const p = (...xs: string[]) => path.join(dir, ...xs);
const pairs = () => [
  { src: p("stage", "rec.json"), dest: p("repo", "data", "daily", "rec.json") },
  { src: p("stage", "M.md"), dest: p("repo", "docs", "M.md") },
];
const leftovers = async () => [...(await readdir(p("repo", "docs"))), ...(await readdir(p("repo", "data", "daily")).catch(() => [] as string[]))].filter((f) => /install-/.test(f));

describe("installAtomically", () => {
  it("installs every file (creating folders) and leaves no temp files", async () => {
    await installAtomically(pairs());
    expect(await readFile(p("repo", "data", "daily", "rec.json"), "utf8")).toBe("new record");
    expect(await readFile(p("repo", "docs", "M.md"), "utf8")).toBe("new doc");
    expect(await leftovers()).toEqual([]);
  });
  it("rolls back the first file when the second rename fails", async () => {
    await expect(
      installAtomically(pairs(), {
        beforeRename: (_dest, i) => {
          if (i === 1) throw new Error("disk full");
        },
      }),
    ).rejects.toThrow(/disk full/);
    // The record did not exist before: removed again; the doc is untouched.
    await expect(readFile(p("repo", "data", "daily", "rec.json"), "utf8")).rejects.toThrow();
    expect(await readFile(p("repo", "docs", "M.md"), "utf8")).toBe("old doc");
    expect(await leftovers()).toEqual([]);
  });
  it("restores a replaced file from its backup when a later step fails", async () => {
    await mkdir(p("repo", "data", "daily"), { recursive: true });
    await writeFile(p("repo", "data", "daily", "rec.json"), "old record");
    // The doc's destination is a non-empty directory: the rename itself fails after the record was replaced.
    await rm(p("repo", "docs", "M.md"));
    await mkdir(p("repo", "docs", "M.md", "x"), { recursive: true });
    await expect(installAtomically(pairs())).rejects.toThrow();
    expect(await readFile(p("repo", "data", "daily", "rec.json"), "utf8")).toBe("old record");
    expect(await leftovers()).toEqual([]);
  });
  it("changes nothing when a source is missing", async () => {
    await rm(p("stage", "M.md"));
    await expect(installAtomically(pairs())).rejects.toThrow();
    await expect(readFile(p("repo", "data", "daily", "rec.json"), "utf8")).rejects.toThrow();
    expect(await readFile(p("repo", "docs", "M.md"), "utf8")).toBe("old doc");
    expect(await leftovers()).toEqual([]);
  });
});
