// Loads the built package by its own name, as a consumer would, so it needs `pnpm build` first.
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build as viteBuild } from "vite-plus";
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
    expect(version.stdout).toBe(`${packageJson.version}\n`);

    const sideEffect = join(dir, "side-effect.mjs");
    const marker = join(dir, "loaded");
    await writeFile(
      sideEffect,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`,
    );
    const badFormat = spawnSync(
      process.execPath,
      ["dist/bin.mjs", sideEffect, "--format", "yaml"],
      {
        encoding: "utf8",
        // An agent running the suite would get the error on stdout instead of stderr.
        env: { ...process.env, AI_AGENT: "0" },
      },
    );
    expect(badFormat.status).toBe(2);
    expect(badFormat.stderr).toContain("--format yaml is not a format");
    await expect(rm(marker)).rejects.toThrow();

    const help = spawnSync(process.execPath, ["dist/bin.mjs", "--help"], {
      encoding: "utf8",
      env: { ...process.env, AI_AGENT: "0" },
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: whocalls");
    expect(help.stdout).not.toContain("no problems");
    for (const line of help.stdout.split("\n")) expect(line.length).toBeLessThanOrEqual(80);

    const badFlag = spawnSync(process.execPath, ["dist/bin.mjs", "--bogus.flag"], {
      encoding: "utf8",
      env: { ...process.env, AI_AGENT: "0" },
    });
    expect(badFlag.status).toBe(2);
    expect(badFlag.stderr).toContain("Unknown option '--bogus.flag'");
    expect(badFlag.stderr).toContain("whocalls --help");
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
    expect(stripped.error.fix).toContain(
      `Run \`NODE_OPTIONS=--experimental-strip-types npx whocalls '${plain}'\``,
    );

    const withEnum = join(dir, "enum.ts");
    await writeFile(withEnum, "enum Kind { Read }\nexport const registry = Kind.Read;\n");
    expect((await run(withEnum)).error).toMatchObject({
      code: "WHOCALLS_TYPESCRIPT_SYNTAX",
      message: `${withEnum} or a module it imports: TypeScript enum is not supported in strip-only mode.`,
    });
  });

  it("gives a command that runs a TypeScript registry whose name starts with a dash", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whocalls-bin-"));
    const bin = join(process.cwd(), "dist/bin.mjs");
    const npx = `#!/bin/sh\nshift\nexec "${process.execPath}" "${bin}" "$@"\n`;
    await writeFile(join(dir, "npx"), npx, { mode: 0o755 });
    await writeFile(
      join(dir, "-net's.ts"),
      `import { createRegistry } from ${JSON.stringify(join(process.cwd(), "dist/index.mjs"))};
export const registry = createRegistry([], { name: "net" as string, version: "1.0.0", description: "Network checks.", callers: ["cli"] });\n`,
    );
    const options = {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, AI_AGENT: "0", PATH: `${dir}:${process.env.PATH}` },
    } as const;
    const failed = spawnSync(
      process.execPath,
      ["--no-experimental-strip-types", bin, "--", "-net's.ts"],
      options,
    );
    const command = /`(NODE_OPTIONS=.+?)`/.exec(failed.stderr)![1]!;
    expect(command).toContain("npx whocalls -- ");
    expect(spawnSync("sh", ["-c", command], options)).toMatchObject({ status: 0, stderr: "" });
  });

  it("fails with the next command when it has no module to read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whocalls-bin-"));
    const run = (...args: string[]) => {
      const { status, stdout } = spawnSync(process.execPath, ["dist/bin.mjs", ...args, "--json"], {
        encoding: "utf8",
      });
      return { status, error: JSON.parse(stdout).error };
    };

    const bare = run();
    expect(bare.status).toBe(2);
    expect(bare.error.fix).toContain("`npx whocalls ./src/registry.ts`");

    const absent = run(join(dir, "registry.ts"));
    expect(absent.status).toBe(2);
    expect(absent.error.message).toBe(`${join(dir, "registry.ts")} does not exist.`);

    const uninstalled = join(dir, "uninstalled.mjs");
    await writeFile(uninstalled, 'import "@acme/not-installed/schema";\n');
    const needs = run(uninstalled);
    expect(needs.status).toBe(1);
    expect(needs.error).toMatchObject({
      code: "ERR_MODULE_NOT_FOUND",
      message: expect.stringContaining("'@acme/not-installed' imported from "),
      fix: "Install the project's dependencies.",
    });
  });

  it.each([
    "dist/index.mjs",
    "dist/mcp.mjs",
    "dist/http.mjs",
    "dist/client.mjs",
    "dist/remote.mjs",
  ])("bundles %s for browser and Worker runtimes without node: imports", async (entry) => {
    const dir = await mkdtemp(join(tmpdir(), "whocalls-web-"));
    try {
      const entryFile = join(dir, "entry.mjs");
      await writeFile(entryFile, `export * from ${JSON.stringify(join(process.cwd(), entry))};\n`);
      const built = await viteBuild({
        root: dir,
        logLevel: "silent",
        build: {
          write: false,
          minify: false,
          lib: { entry: entryFile, formats: ["es"], fileName: "bundle" },
        },
      });
      const outputs = (Array.isArray(built) ? built : [built]).flatMap((item) =>
        "output" in item ? item.output : [],
      );
      const chunks = outputs.filter((item) => item.type === "chunk");
      expect(chunks.map((chunk) => chunk.fileName)).toEqual(["bundle.mjs"]);
      expect(chunks.flatMap((chunk) => [...chunk.imports, ...chunk.dynamicImports])).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves MCP over Node process stdin and stdout when stdio() receives no streams", () => {
    const indexUrl = pathToFileURL(join(process.cwd(), "dist/index.mjs")).href;
    const mcpUrl = pathToFileURL(join(process.cwd(), "dist/mcp.mjs")).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { createRegistry, defineOperation } from ${JSON.stringify(indexUrl)};
import { createMcpServer } from ${JSON.stringify(mcpUrl)};
const input = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }), jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) } } };
const ping = defineOperation()({ name: "net.ping", kind: "read", description: "Pings.", input, run: () => "pong", mcp: { tool: "ping", title: "Ping" } });
const registry = createRegistry([ping], { name: "net", version: "1.0.0", callers: ["mcp"] });
const server = createMcpServer(registry, { context: () => ({ app: {}, actor: { id: "u1" } }) });
await server.stdio();`,
      ],
      {
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
        encoding: "utf8",
      },
    );
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
});
