import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { ClientScan } from "./interfaces.ts";

const EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const SKIPPED = new Set(["node_modules", "dist", ".git"]);

export interface ScanOptions {
  /** The project root. File names in the result are relative to it. */
  root: string;
  /** Directories under `root` to read, recursively. Defaults to `["src"]`. */
  include?: string[];
  /** Identifiers the typed client is held in. Defaults to `["client"]`. */
  client?: string[];
}

/**
 * Finds the operations each source file calls through the typed client, as text: no parser.
 * It reads `client.flags.set(…)`, `client["app-env"].set(…)` and `client.call("flags.set", …)`
 * in .ts, .tsx, .js, .vue and .svelte files. It does not see a name built at run time, a client passed under another
 * identifier, or a hand-written `fetch`, and it counts calls inside comments.
 */
export function scanClientCalls(options: ScanOptions): ClientScan {
  const root = resolve(options.root);
  const clients = (options.client ?? ["client"]).map((id) => id.replace(/[$]/g, "\\$&"));
  const ids = `(?<![\\w$.])(?:${clients.join("|")})`;
  const segment = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
  // `.flags` or, for a segment with a hyphen, `["app-env"]`, each optionally behind `?.`.
  const quoted = ['"', "'", "`"].map((quote) => `${quote}${segment}${quote}`).join("|");
  const step = `\\s*(?:\\??\\.\\s*[a-z][a-z0-9]*|(?:\\?\\.)?\\s*\\[\\s*(?:${quoted})\\s*\\])`;
  const chain = new RegExp(`${ids}((?:${step}){2,})\\s*\\(`, "g");
  const byName = new RegExp(
    `${ids}\\s*\\??\\.\\s*call\\s*\\(\\s*(["'\`])(${segment}(?:\\.${segment})+)\\1`,
    "g",
  );

  const scan: ClientScan = {};
  for (const dir of options.include ?? ["src"]) {
    const start = join(root, dir);
    const relStart = relative(root, start).split("\\").join("/");
    if (relStart !== "" && relStart.split("/").some((segment) => SKIPPED.has(segment))) continue;
    for (const full of walkSourceFiles(start)) {
      const file = relative(root, full).split("\\").join("/");
      const source = readFileSync(full, "utf8");
      const calls = new Set<string>();
      for (const match of source.matchAll(chain)) {
        const segments = [...match[1]!.matchAll(/[a-z][a-z0-9-]*/g)].map(([word]) => word);
        calls.add(segments.join("."));
      }
      for (const match of source.matchAll(byName)) calls.add(match[2]!);
      if (calls.size > 0) scan[file] = [...calls].sort();
    }
  }
  return scan;
}

function walkSourceFiles(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) walkSourceFiles(join(dir, entry.name), files);
      continue;
    }
    if (!EXTENSIONS.test(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isFile() || (entry.isSymbolicLink() && statSync(full).isFile())) {
      files.push(full);
    }
  }
  return files;
}

export interface WhocallsUiOptions extends Omit<ScanOptions, "root"> {
  /** Defaults to the Vite project root. */
  root?: string;
  /** Where the scan is written, relative to the root. Defaults to `.whocalls/ui.json`. */
  output?: string;
}

/** The part of a Vite plugin this one uses, so `vite` is not a dependency. */
export interface WhocallsUiPlugin {
  name: string;
  apply: "build";
  configResolved(config: { root: string }): void;
  buildStart(): void;
}

/** Scans the project at the start of each build and writes the `ClientScan` as JSON, for `uiSurface` in a test. */
export function whocallsUi(options: WhocallsUiOptions = {}): WhocallsUiPlugin {
  let root = options.root ?? process.cwd();
  return {
    name: "whocalls-ui",
    apply: "build",
    configResolved(config) {
      root = options.root ?? config.root;
    },
    buildStart() {
      const target = resolve(root, options.output ?? ".whocalls/ui.json");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(scanClientCalls({ ...options, root }), null, 2)}\n`);
    },
  };
}
