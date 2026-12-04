// An app that gitignores its local rounds must still get their Tailwind classes.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tailwindSource, tailwindSources } from "../server/lab-dir";

type Source = { base: string; pattern: string; negated: boolean };
type OxideScanner = new (opts: { sources: Source[] }) => { scan(): string[] };

const require = createRequire(import.meta.url);
const { Scanner } = require(
  require.resolve("@tailwindcss/oxide", {
    paths: [require.resolve("@tailwindcss/vite")],
  }),
) as { Scanner: OxideScanner };

let repo: string;
let dataDir: string;

const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

const candidates = async (css: string) => {
  const { sources } = await compile(css, { base: repo });
  return new Scanner({ sources }).scan();
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "taste-sources-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  dataDir = join(repo, ".taste-lab");
  write(
    join(repo, ".gitignore"),
    "/.taste-lab/rounds/round-002/\n/.taste-lab/library/local-card/\n",
  );
  write(
    join(dataDir, "rounds", "round-001", "a.tsx"),
    'export default () => <p className="text-[11.5px]" />;\n',
  );
  write(
    join(dataDir, "rounds", "round-002", "a.tsx"),
    'export default () => <p className="text-[12.5px]" />;\n',
  );
  write(
    join(dataDir, "library", "local-card", "LocalCard.tsx"),
    'export const LocalCard = () => <p className="text-[13.5px]" />;\n',
  );
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("tailwind sources of a data dir", () => {
  it("the data dir rule alone misses gitignored rounds and library entries", async () => {
    const found = await candidates(tailwindSource(dataDir));
    expect(found).toContain("text-[11.5px]");
    expect(found).not.toContain("text-[12.5px]");
    expect(found).not.toContain("text-[13.5px]");
  });

  it("scans gitignored rounds and library entries", async () => {
    const found = await candidates(tailwindSources(dataDir));
    expect(found).toEqual(
      expect.arrayContaining([
        "text-[11.5px]",
        "text-[12.5px]",
        "text-[13.5px]",
      ]),
    );
  });

  it("lists the data dir, then each round and library folder", () => {
    expect(tailwindSources(dataDir).split("\n")).toEqual([
      `@source "${dataDir}";`,
      `@source "${join(dataDir, "rounds", "round-001")}";`,
      `@source "${join(dataDir, "rounds", "round-002")}";`,
      `@source "${join(dataDir, "library", "local-card")}";`,
    ]);
  });

  it("skips a folder whose path Tailwind cannot carry", () => {
    mkdirSync(join(dataDir, "rounds", "draft*"));
    expect(tailwindSources(dataDir)).not.toContain("draft*");
  });
});
