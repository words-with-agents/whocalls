// Loads the built package by its own name, as a consumer would, so it needs `pnpm build` first.
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import packageJson from "../package.json" with { type: "json" };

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

  it.each([
    "whocalls/mcp",
    "whocalls/http",
    "whocalls/client",
    "whocalls/remote",
    "whocalls/cli",
    "whocalls/vite",
  ])("loads %s", async (subpath) => {
    await expect(import(subpath)).resolves.toBeDefined();
  });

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
    expect(version.stdout).toContain(packageJson.version);
  });

  it("says how to run a TypeScript registry when Node cannot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whocalls-bin-"));
    const plain = join(dir, "registry.ts");
    await writeFile(plain, "export const registry: unknown = undefined;\n");
    const run = (file: string, flags: string[] = []) =>
      promisify(execFile)("node", [...flags, "dist/bin.mjs", file, "--json"]).then(
        () => expect.unreachable(),
        (error: { code: number; stdout: string }) => ({
          code: error.code,
          error: JSON.parse(error.stdout).error,
        }),
      );

    const stripped = await run(plain, ["--no-experimental-strip-types"]);
    expect(stripped.code).not.toBe(0);
    expect(stripped.error).toMatchObject({
      code: "WHOCALLS_NO_TYPESCRIPT",
      message: `Node ${process.version} cannot run TypeScript, so it cannot load ${plain}.`,
    });
    expect(stripped.error.fix).toContain("NODE_OPTIONS=--experimental-strip-types");

    const withEnum = join(dir, "enum.ts");
    await writeFile(withEnum, "enum Kind { Read }\nexport const registry = Kind.Read;\n");
    expect((await run(withEnum)).error).toMatchObject({
      code: "WHOCALLS_TYPESCRIPT_SYNTAX",
      message: `${withEnum} or a module it imports: TypeScript enum is not supported in strip-only mode.`,
    });
  });
});
