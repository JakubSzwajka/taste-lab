// An app that gitignores its local rounds must still get their Tailwind classes.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initDataDir } from "../cli/init";
import { serve } from "../cli/serve";
import { tailwindSource, tailwindSources } from "../server/lab-dir";
import { freePort } from "./free-port";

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

describe("tailwind sources on a running lab", () => {
  let lab: string;
  const env = { ...process.env };

  beforeEach(() => {
    lab = join(repo, "app", ".taste-lab");
    initDataDir(lab);
    write(join(repo, ".gitignore"), "/app/.taste-lab/rounds/\n");
    write(
      join(lab, "rounds", "round-001", "a.tsx"),
      'export default () => <p className="text-[11.5px]" />;\n',
    );
  });

  const restoreEnv = () => {
    for (const key of ["TASTE_LAB_DIR", "TMPDIR"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  };
  afterEach(restoreEnv);

  const start = async () => {
    const { server, url } = await serve(lab, await freePort());
    const css = async () => (await fetch(`${url}src/index.css?direct`)).text();
    return { server, css };
  };
  const addRound = () =>
    write(
      join(lab, "rounds", "round-003", "a.tsx"),
      'export default () => <p className="text-[14.5px]" />;\n',
    );

  it("scans a new gitignored round without a restart", async () => {
    const { server, css } = await start();
    try {
      expect(await css()).not.toContain("14.5px");
      addRound();
      await vi.waitFor(async () => expect(await css()).toContain("14.5px"), {
        timeout: 10_000,
        interval: 200,
      });
    } finally {
      await server.close();
    }
  }, 30_000);

  it.skipIf(process.getuid?.() === 0)(
    "stays up when it cannot write its temp sources file",
    async () => {
      const readOnly = join(repo, "read-only");
      mkdirSync(readOnly, { mode: 0o555 });
      process.env.TMPDIR = readOnly;
      const { server, css } = await start();
      restoreEnv();
      try {
        expect(await css()).toContain("11.5px");
        const seen = new Promise((done) => server.watcher.once("add", done));
        addRound();
        await seen;
        expect(await css()).toContain("11.5px");
      } finally {
        await server.close();
      }
    },
    30_000,
  );
});
