// Loads the built package by its own name, as a consumer would, so it needs `pnpm build` first.
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";

describe("dist", () => {
  it("exports the core", async () => {
    const core = await import("whocalls");
    expect(Object.keys(core).sort()).toEqual([
      "OperationDefinitionError",
      "OperationError",
      "createRegistry",
      "defineOperation",
      "formatMatrix",
      "unchanged",
    ]);
  });

  it("exports the check", async () => {
    const check = await import("whocalls/check");
    expect(Object.keys(check).sort()).toEqual([
      "checkBoundary",
      "checkInterfaces",
      "cliSurface",
      "httpSurface",
      "mcpSurface",
      "uiSurface",
    ]);
  });

  it.each(["whocalls/mcp", "whocalls/http", "whocalls/client", "whocalls/cli", "whocalls/vite"])(
    "loads %s",
    async (subpath) => {
      await expect(import(subpath)).resolves.toBeDefined();
    },
  );

  it("prints the matrix of a registry module with the whocalls binary", async () => {
    // A hand-written Standard Schema keeps the fixture free of a schema library.
    const dir = await mkdtemp(join(tmpdir(), "whocalls-bin-"));
    const module = join(dir, "registry.mjs");
    await writeFile(
      module,
      `import { createRegistry, defineOperation } from "${pathToFileURL(join(process.cwd(), "dist/index.mjs")).href}";
const input = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }), jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) } } };
const ping = defineOperation()({ name: "net.ping", kind: "read", description: "Pings.", input, run: () => "pong", mcp: { tool: "ping", title: "Ping" } });
export const registry = createRegistry([ping], { name: "net", version: "1.0.0", callers: ["cli", "mcp"] });
`,
    );
    const { stdout } = await promisify(execFile)("node", ["dist/bin.mjs", module, "--json"]);
    expect(JSON.parse(stdout).answer).toContain("| net.ping  | net ping | ping ");
    const version = await promisify(execFile)("node", ["dist/bin.mjs", "--version"]);
    expect(version.stdout).toContain("0.0.0");
  });
});
