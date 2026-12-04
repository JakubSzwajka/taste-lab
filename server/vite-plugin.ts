import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Logger, Plugin, ViteDevServer } from "vite";
import { themeToCss } from "../src/lib/taste-theme.ts";
import { onAppendOf } from "./events.ts";
import {
  labPaths,
  readLabConfig,
  tailwindSources,
  unsafeDirReason,
} from "./lab-dir.ts";
import { fromLoopbackOf, lanSettingsOf } from "./lan-gate.ts";
import { createTasteMiddleware } from "./taste-log.ts";
import { loadTheme } from "./theme-file.ts";

export const CONFIG_MODULE = "virtual:taste-lab/config";
const RESOLVED_CONFIG = `\0${CONFIG_MODULE}`;
export const THEME_MODULE = "virtual:taste-lab/theme";
const RESOLVED_THEME = `\0${THEME_MODULE}`;
/**
 * The theme as a stylesheet of its own, imported after `src/index.css`. It is not
 * appended to index.css: Tailwind recompiles index.css only when a file it imports
 * changes, so edits to appended text would not show.
 */
export const THEME_CSS = "virtual:taste-lab/theme.css";
const RESOLVED_THEME_CSS = `\0${THEME_CSS}`;
export const THEME_EVENT = "taste-lab:theme";

const inside = (dir: string, file: string) => {
  const rel = relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
};

/**
 * Serves one `.taste-lab` data dir.
 * - `/api/taste` reads and appends `<dataDir>/taste.jsonl` (dev and preview).
 * - `virtual:taste-lab/config` exposes config.json (the app name).
 * - Adds `@source` rules for the data dir and each round and library folder, so
 *   Tailwind scans them even when the app gitignores them.
 * - `virtual:taste-lab/theme.css` resets prototype scopes to shadcn stock plus
 *   accepted `<dataDir>/theme.css` values. It never targets page chrome. Explicit
 *   light/dark scopes support either canvas mode in either lab mode. Round
 *   `tokens` are inline styles and still win.
 * - `virtual:taste-lab/theme` exposes stock and theme tokens to the Theme page.
 * - Watches the data dir. A new file there regenerates the stylesheet: Tailwind
 *   only re-scans when the CSS module is transformed again, and nothing else
 *   invalidates it for a file it has never seen. In dev the `@source` rules live in a
 *   per-server temp file the stylesheet imports: Tailwind keeps its compiler, and so
 *   its `@source` list, until a CSS dependency changes, so a new round or library
 *   folder rewrites that file. If it cannot be written, the rules go inline and new
 *   folders need a restart. theme.css is handled on its own:
 *   add, edit or delete reloads its stylesheet and pushes the new tokens to open tabs.
 * Must come before `tailwindcss()` in the plugin list.
 */
export function tasteLab(opts: { dataDir: string; css: string }): Plugin {
  const { dataDir, css } = opts;
  const log = labPaths(dataDir).log;
  let logger: Logger | undefined;
  let tempDir: string | undefined;
  let sourcesFile: string | null = null;
  let written: string | null = null;
  let warned = false;
  const warn = (what: string, e: unknown) => {
    if (warned) return;
    warned = true;
    logger?.warn(
      `taste-lab: ${what}: ${(e as Error).message}. Restart the lab to pick up new round or library folders.`,
    );
  };
  return {
    name: "taste-lab",
    enforce: "pre",
    resolveId(id) {
      if (id === CONFIG_MODULE) return RESOLVED_CONFIG;
      if (id === THEME_MODULE) return RESOLVED_THEME;
      if (id === THEME_CSS) return RESOLVED_THEME_CSS;
    },
    load(id) {
      if (id === RESOLVED_THEME) return themeModule(loadTheme(dataDir, css));
      if (id === RESOLVED_THEME_CSS) {
        const { stock, theme } = loadTheme(dataDir, css);
        return themeToCss(stock, theme);
      }
      if (id !== RESOLVED_CONFIG) return;
      return `export default ${JSON.stringify(readLabConfig(dataDir))};`;
    },
    transform: {
      filter: { id: /\.css(?:\?.*)?$/ },
      handler(code, id) {
        if (id.split("?")[0] !== css) return;
        const sources = tailwindSources(dataDir);
        if (sourcesFile) {
          try {
            if (sources !== written) writeFileSync(sourcesFile, sources);
            written = sources;
            const q = sourcesFile.includes('"') ? "'" : '"';
            return `${code}\n@import ${q}${sourcesFile}${q};\n`;
          } catch (e) {
            warn(`cannot write ${sourcesFile}`, e);
            sourcesFile = null;
          }
        }
        return `${code}\n${sources}\n`;
      },
    },
    configureServer(server) {
      // Per server: LAN settings, listener check and answer hook come from this
      // server's own plugin list.
      const plugins = server.config.plugins;
      logger = server.config.logger;
      try {
        tempDir = mkdtempSync(join(tmpdir(), "taste-lab-css-"));
        const reason = unsafeDirReason(tempDir);
        if (reason) throw new Error(`${tempDir} ${reason}`);
        sourcesFile = join(tempDir, "sources.css");
      } catch (e) {
        warn("cannot create a temp dir for Tailwind sources", e);
      }
      const failed = (e: unknown) =>
        logger?.error(`taste-lab: ${(e as Error).message}`);
      server.middlewares.use(
        createTasteMiddleware(log, {
          lan: lanSettingsOf(plugins),
          fromLoopback: fromLoopbackOf(plugins),
          onAppend: onAppendOf(plugins),
        }),
      );
      server.watcher.add(dataDir);
      const themeFile = labPaths(dataDir).theme;
      server.watcher.on("add", (file) => {
        if (file === themeFile) {
          reloadTheme(server, css, dataDir).catch(failed);
        } else if (inside(dataDir, file)) reloadCss(server, css).catch(failed);
      });
      for (const event of ["change", "unlink"] as const) {
        server.watcher.on(event, (file) => {
          if (file === themeFile) {
            reloadTheme(server, css, dataDir).catch(failed);
          }
        });
      }
    },
    closeBundle() {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    },
    configurePreviewServer(server) {
      server.middlewares.use(createTasteMiddleware(log));
    },
  };
}

async function reloadCss(server: ViteDevServer, css: string) {
  const mods = server.moduleGraph.getModulesByFile(css);
  for (const mod of mods ?? []) await server.reloadModule(mod);
}

/** Client module: the theme data, plus a subscription the HMR event feeds. */
function themeModule(data: unknown) {
  return `let current = ${JSON.stringify(data)};
const subs = new Set();
export const getThemeData = () => current;
export const subscribeThemeData = (fn) => {
  subs.add(fn);
  return () => subs.delete(fn);
};
if (import.meta.hot) {
  import.meta.hot.on(${JSON.stringify(THEME_EVENT)}, (next) => {
    current = next;
    for (const fn of subs) fn();
  });
}
`;
}

/** theme.css changed: rebuild the stylesheet and tell open tabs the new tokens. */
async function reloadTheme(
  server: ViteDevServer,
  css: string,
  dataDir: string,
) {
  const mod = server.moduleGraph.getModuleById(RESOLVED_THEME);
  if (mod) server.moduleGraph.invalidateModule(mod); // a reload gets fresh data
  const sheet = server.moduleGraph.getModuleById(RESOLVED_THEME_CSS);
  if (sheet) await server.reloadModule(sheet);
  server.ws.send({
    type: "custom",
    event: THEME_EVENT,
    data: loadTheme(dataDir, css),
  });
}
