import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { checkInterfaces, httpSurface, uiSurface } from "../src/check.ts";
import { createHttpHandler } from "../src/http.ts";
import type { HttpManifest } from "../src/interfaces.ts";
import { scanClientCalls, whocallsUi } from "../src/vite.ts";
import { createApp } from "./example/app.ts";
import { registry } from "./example/registry.ts";

const root = join(import.meta.dirname, "fixtures/ui");
const handler = createHttpHandler(registry, { context: () => ({ app: createApp() }) });

const scratch = mkdtempSync(join(tmpdir(), "whocalls-vite-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("scanClientCalls", () => {
  it("finds member chains and call(name) in ts, tsx, js, vue and svelte", () => {
    expect(scanClientCalls({ root, include: ["complete"] })).toEqual({
      "complete/ClearCache.js": ["cache.clear"],
      "complete/Export.ts": ["flags.export"],
      "complete/FlagList.vue": ["flags.find"],
      "complete/Notice.svelte": ["notices.post"],
      "complete/SetFlag.tsx": ["flags.set"],
    });
  });

  it("leaves out files with no call, and other objects with a flags member", () => {
    expect(scanClientCalls({ root, include: ["unknown"] })).toEqual({
      "unknown/Broken.ts": ["flags.destroy"],
    });
  });

  it("reads the identifiers it is given", () => {
    expect(scanClientCalls({ root, include: ["complete"], client: ["api"] })).toEqual({});
    expect(
      Object.keys(scanClientCalls({ root, include: ["complete"], client: ["client", "api"] })),
    ).toHaveLength(5);
  });

  it("prunes skipped directories before descending and handles symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "whocalls-vite-prune-"));
    const lockedDirs: string[] = [];
    try {
      mkdirSync(join(dir, "src/dist-utils"), { recursive: true });
      mkdirSync(join(dir, "src/node_modules/pkg"), { recursive: true });
      mkdirSync(join(dir, "node_modules/locked"), { recursive: true });
      mkdirSync(join(dir, "dist/locked"), { recursive: true });
      mkdirSync(join(dir, ".git/locked"), { recursive: true });

      writeFileSync(join(dir, "src/App.ts"), "client.flags.find({});\n");
      writeFileSync(join(dir, "src/dist-utils/Helper.ts"), "client.flags.export({});\n");
      writeFileSync(join(dir, "src/node_modules/pkg/Ignored.ts"), "client.flags.set({});\n");
      writeFileSync(join(dir, "dist/Built.js"), "client.cache.clear({});\n");
      writeFileSync(join(dir, "Target.ts"), "client.notices.post({});\n");
      symlinkSync(join(dir, "Target.ts"), join(dir, "src/Linked.ts"));
      // A directory symlink must not be followed (would loop otherwise).
      symlinkSync(join(dir, "src"), join(dir, "src/loop"));

      if (process.getuid?.() !== 0) {
        for (const name of ["node_modules/locked", "dist/locked", ".git/locked"]) {
          const locked = join(dir, name);
          chmodSync(locked, 0o000);
          lockedDirs.push(locked);
        }
      }

      expect(scanClientCalls({ root: dir, include: ["src", "dist"] })).toEqual({
        "src/App.ts": ["flags.find"],
        "src/Linked.ts": ["notices.post"],
        "src/dist-utils/Helper.ts": ["flags.export"],
      });
      expect(scanClientCalls({ root: dir, include: ["."] })).toEqual({
        "Target.ts": ["notices.post"],
        "src/App.ts": ["flags.find"],
        "src/Linked.ts": ["notices.post"],
        "src/dist-utils/Helper.ts": ["flags.export"],
      });
    } finally {
      for (const locked of lockedDirs) chmodSync(locked, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("whocallsUi", () => {
  it("writes the scan as JSON at the start of a build", () => {
    const output = join(scratch, "ui.json");
    const written = whocallsUi({ include: ["complete"], output });
    expect(written).toMatchObject({ name: "whocalls-ui", apply: "build" });
    written.configResolved({ root });
    written.buildStart();
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(
      scanClientCalls({ root, include: ["complete"] }),
    );
  });
});

describe("with the check", () => {
  async function http() {
    const manifest = (await (
      await handler.fetch(
        new Request("https://flags.example/operations", { headers: { "whocalls-caller": "ui" } }),
      )
    ).json()) as HttpManifest;
    return httpSurface(manifest);
  }

  it("reports no problem for a UI that calls every operation it is served, one per file", async () => {
    const ui = uiSurface(scanClientCalls({ root, include: ["complete"] }));
    const { problems } = checkInterfaces(registry, { http: handler.surface(), ui });
    expect(
      problems.filter((problem) => problem.caller === "ui" || problem.caller === "http"),
    ).toEqual([]);
    expect(await http()).not.toContainEqual(expect.objectContaining({ id: "keys.rotate" }));
  });

  it("reports a UI file that calls an operation the registry does not have", () => {
    const ui = uiSurface(scanClientCalls({ root, include: ["complete", "unknown"] }));
    const { problems } = checkInterfaces(registry, { http: handler.surface(), ui });
    expect(problems.filter((problem) => problem.caller === "ui")).toEqual([
      expect.objectContaining({
        code: "UNKNOWN_OPERATION",
        entry: "unknown/Broken.ts",
        operation: "flags.destroy",
      }),
    ]);
  });
});
