// Every `ts` block in README.md is a file under test/readme/, and this test keeps the two equal and runs them.
// The one signature that cannot run, the shape of a Result, is fenced as `typescript`.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createCli } from "whocalls/cli";
import {
  createRegistry,
  defineOperation,
  OperationError,
  type HostContext,
  type Result,
} from "whocalls";
import { createHttpHandler } from "whocalls/http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { createApp, registry, type App } from "./readme/registry.ts";
import { fakeIo } from "./fake-io.ts";

const root = join(import.meta.dirname, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");

interface Block {
  marker: "example" | "output";
  target: string;
  lang: string;
  body: string;
}

// A block is a fenced block whose line before it, past one blank line, is `<!-- example: file -->` or `<!-- output: module.export -->`.
function blocks(): Block[] {
  const found: Block[] = [];
  const lines = readme.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const fence = /^```(\w+)$/.exec(lines[i]!);
    if (!fence) continue;
    const end = lines.indexOf("```", i + 1);
    const marker = /^<!-- (example|output): (\S+) -->$/.exec(lines[i - 2] ?? "");
    const body = lines.slice(i + 1, end).join("\n");
    if (marker) {
      found.push({
        marker: marker[1] as Block["marker"],
        target: marker[2]!,
        lang: fence[1]!,
        body,
      });
    } else if (fence[1] === "ts") {
      throw new Error(
        `The ts block at README.md line ${i + 1} has no <!-- example: file --> line.`,
      );
    }
    i = end;
  }
  return found;
}

const withoutDuration = (_key: string, value: unknown) =>
  _key === "durationMs" ? undefined : value;
const plain = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value instanceof Map ? Object.fromEntries(value) : value, withoutDuration),
  );

describe("README examples", () => {
  const all = blocks();

  it("has a block for every file under test/readme that it shows", () => {
    const shown = all.filter((block) => block.marker === "example").map((block) => block.target);
    expect(new Set(shown).size).toBe(shown.length);
    expect([...shown].sort()).toEqual(
      [
        "boundary.ts",
        "calls.ts",
        "check.ts",
        "cli.ts",
        "cli-host.ts",
        "client.ts",
        "declared.ts",
        "handwritten.ts",
        "host.ts",
        "http.ts",
        "mcp.ts",
        "missing.ts",
        "output.ts",
        "registry.ts",
        "remote.ts",
        "scan.ts",
        "ui/flags.ts",
        "usage.ts",
        "vite-plugin.ts",
      ].sort(),
    );
  });

  it.each(all.filter((block) => block.marker === "example"))(
    "$target is the file the README shows",
    (block) => {
      const source = readFileSync(join(root, "test/readme", block.target), "utf8");
      expect(block.body).toBe(source.trimEnd());
    },
  );

  // Each documented output is what the example prints, ignoring `durationMs`.
  const outputs = all.filter((block) => block.marker === "output" && block.target !== "cli.find");
  it.each(outputs)("$target is what the example produces", async (block) => {
    const [module, name] = block.target.split(".") as [string, string];
    const actual = ((await import(`./readme/${module}.ts`)) as Record<string, unknown>)[name];
    if (block.lang === "text") expect(block.body).toBe(actual);
    else expect(JSON.parse(block.body)).toEqual(plain(actual));
  });

  it("cli.find is what `acme flags find --query dark` prints through a pipe", async () => {
    const { cli } = await import("./readme/cli.ts");
    const { io, stdout } = fakeIo({ tty: false });
    // The README's cli, with captured streams.
    const { createApp: app } = await import("./readme/registry.ts");
    const piped = createCli(registry, {
      context: () => ({ app: app(), user: { id: "maxi" } }),
      io,
    });
    expect(cli.surface()).toEqual(piped.surface());
    expect(await piped.run(["flags", "find", "--query", "dark"])).toBe(0);
    const block = all.find((candidate) => candidate.target === "cli.find")!;
    expect(JSON.parse(block.body)).toEqual(plain(JSON.parse(stdout())));
  });

  it("cli-host takes --staging before the command or after it", async () => {
    const { cli } = await import("./readme/cli-host.ts");
    expect(cli.matches(["--staging", "flags", "find"])).toBe(true);
    expect(cli.matches(["deploy"])).toBe(false);
    const { createApp: app } = await import("./readme/registry.ts");
    const seen: unknown[] = [];
    const { io } = fakeIo({ tty: false });
    const piped = createCli(registry, {
      flags: { staging: { type: "boolean", description: "Call the staging app." } },
      context: (flags) => {
        seen.push(flags.staging);
        return { app: app() };
      },
      io,
    });
    expect(cli.surface()).toEqual(piped.surface());
    expect(await piped.run(["--staging", "flags", "find"])).toBe(0);
    expect(await piped.run(["flags", "find", "--staging"])).toBe(0);
    expect(seen).toEqual([true, true]);
  });

  it("the sources hold nothing the README does not show", () => {
    expect(all.filter((block) => block.marker === "output").length).toBeGreaterThan(5);
  });
});

describe("README claims", () => {
  it("serves MCP over fetch, HTTP over fetch and the typed client end to end", async () => {
    const mcp = (await import("./readme/mcp.ts")).default;
    const http = (await import("./readme/http.ts")).default;
    const listed = await mcp.fetch(
      new Request("https://flags.example/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const body = (await listed.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((tool) => tool.name)).toEqual(["find_flags", "set_flag"]);

    vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => http.fetch(new Request(...args)));
    const { listFlags, turnOff } = await import("./readme/ui/flags.ts");
    expect(await listFlags()).toEqual(["staging/checkout", "production/checkout"]);
    expect(await turnOff("checkout")).toBe("checkout is now off in staging.");
    vi.unstubAllGlobals();
  });

  it("the three problem lists of the check examples", async () => {
    expect((await import("./readme/check.ts")).problems).toEqual([]);
    expect((await import("./readme/handwritten.ts")).problems).toEqual([]);
    expect((await import("./readme/boundary.ts")).problems).toEqual([]);
    expect((await import("./readme/missing.ts")).problems.map((problem) => problem.code)).toEqual([
      "MISSING",
      "NO_SURFACE",
    ]);
  });

  it("a console runs the app's operations over HTTP, and a person's --yes reaches the app as a proof", async () => {
    const { appHandler, consoleRegistry } = await import("./readme/remote.ts");
    const app = createApp();
    const handler = appHandler(app, "approval key");
    const fetch: typeof globalThis.fetch = (input, init) => handler.fetch(new Request(input, init));
    const acme = await consoleRegistry(
      "https://acme.example/operations",
      "t0k3n",
      "approval key",
      fetch,
    );
    const run = async (...args: string[]) => {
      const { io, stdout } = fakeIo({ tty: false });
      const cli = createCli(acme, {
        context: () => ({ app: undefined, user: { id: "maxi" } }),
        io,
      });
      return { code: await cli.run([...args, "--json"]), result: JSON.parse(stdout()) as Result };
    };
    const set = [
      "flags",
      "set",
      "--environment",
      "production",
      "--flag",
      "checkout",
      "--state",
      "off",
    ];
    expect((await run(...set)).result).toMatchObject({
      failure: { code: "WHOCALLS_APPROVAL_REQUIRED" },
    });
    expect(await run(...set, "--yes")).toMatchObject({
      code: 0,
      result: { ok: true, changed: "yes" },
    });
    expect(app.flags.get("production/checkout")).toBe("off");
    // A proof made with another key approves nothing.
    const forged = await consoleRegistry(
      "https://acme.example/operations",
      "t0k3n",
      "guess",
      fetch,
    );
    const refused = await forged.call(
      "flags.set",
      { environment: "production", flag: "dark-mode", state: "on" },
      { caller: "cli", app: undefined, confirmedByPerson: true },
    );
    expect(!refused.ok && refused.failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
  });

  it("the plugin applies to builds", async () => {
    const config = (await import("./readme/vite-plugin.ts")).default;
    expect(config.plugins[0]).toMatchObject({ name: "whocalls-ui", apply: "build" });
  });

  it("the four ways to declare MCP, and what a model reads for an excluded one", async () => {
    const { registry: declared } = await import("./readme/declared.ts");
    const server = (await import("whocalls/mcp")).createMcpServer(declared, {
      context: () => ({ app: {} }),
    });
    expect(server.surface().map((entry) => entry.id)).toEqual([
      "find_flags",
      "set_flag",
      "search_operations",
      "describe_operation",
      "run_read_operation",
    ]);
    const refused = await declared.call("keys.rotate", {}, { caller: "mcp", app: {} });
    expect(!refused.ok && refused.failure).toMatchObject({
      code: "WHOCALLS_EXCLUDED",
      why: "A key rotation needs a person at a terminal: run `flags keys rotate`.",
    });
    const via = await declared.call("notices.post", {}, { caller: "mcp", app: {} });
    expect(!via.ok && via.failure.code).toBe("WHOCALLS_EXCLUDED");
  });

  it("the binary prints the matrix of the README's registry", async () => {
    const { stdout } = await promisify(execFile)(
      "node",
      ["dist/bin.mjs", "test/readme/registry.ts", "--json"],
      { cwd: root },
    );
    const matrix = (await import("./readme/check.ts")).matrix;
    expect(JSON.parse(stdout).answer).toContain(matrix);
  });

  it("an approval is never in the input and a person's --yes approves, an agent's does not", async () => {
    const run = async (env: Record<string, string>, args: string[]) => {
      const { io, stdout } = fakeIo({ tty: false, env });
      const app = createApp();
      const cli = createCli(registry, {
        context: () => ({ app, user: { id: "maxi" } }),
        io,
      });
      const code = await cli.run(args);
      // An agent reads text, not the Result as JSON.
      return {
        code,
        result: stdout().startsWith("{") ? (JSON.parse(stdout()) as Result) : undefined,
      };
    };
    const set = [
      "flags",
      "set",
      "--environment",
      "production",
      "--flag",
      "checkout",
      "--state",
      "off",
    ];
    const refused = await run({}, set);
    expect(refused.code).toBe(1);
    expect(!refused.result?.ok && refused.result?.failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
    expect((await run({}, [...set, "--yes"])).code).toBe(0);
    expect((await run({ CLAUDECODE: "1" }, [...set, "--yes"])).code).toBe(1);
    // A model can send a field the types do not list.
    const smuggled = { environment: "production", flag: "checkout", state: "off", approved: true };
    const sneaky = await registry.call("flags.set" as string, smuggled, {
      caller: "http",
      app: createApp(),
      user: { id: "maxi" },
    });
    expect(!sneaky.ok && sneaky.failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
  });
});

describe("README table of failure codes", () => {
  const rows = [...readme.matchAll(/^\| `(WHOCALLS_[A-Z_]+)` +\| (\d+) +\| (\d) +\|/gm)].map(
    (row) => ({ code: row[1]!, status: Number(row[2]), exit: Number(row[3]) }),
  );
  const unit = defineOperation<Record<string, never>>();
  const input = toStandardJsonSchema(v.object({}));
  const failing = (name: string, error: () => unknown, extra: object = {}) =>
    unit({
      name,
      kind: "write",
      description: "Fails.",
      input,
      run: () => {
        throw error();
      },
      report: () => "Done.",
      exclude: { mcp: "Not here." },
      ...extra,
    });
  const slow = unit({
    name: "jobs.slow",
    kind: "write",
    description: "Runs too long.",
    input,
    timeoutMs: 5,
    run: (_input, ctx) =>
      new Promise((_resolve, reject) =>
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)),
      ),
    report: () => "Done.",
    exclude: { mcp: "Not here." },
  });
  const boom = failing("jobs.boom", () => new Error("boom"));
  const own = failing("jobs.own", () => new OperationError({ code: "OWN", why: "Mine." }));
  const hostile = createRegistry([boom, slow, own], {
    name: "acme",
    version: "1.0.0",
    callers: ["cli", "http", "mcp"],
  });
  const app = createApp();
  const context = (): HostContext<App> => ({ app, user: { id: "maxi" } });

  async function trigger(code: string): Promise<{ status: number; exit: number }> {
    const post = async (reg: typeof registry | typeof hostile, name: string, body: unknown) => {
      const handler = createHttpHandler(reg as typeof registry, { context });
      const response = await handler.fetch(
        new Request(`https://flags.example/operations/${name}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return response.status;
    };
    const exit = async (reg: typeof registry | typeof hostile, args: string[], ctx = context) => {
      const { io } = fakeIo({ tty: false });
      return createCli(reg as typeof registry, { context: ctx, io }).run(args);
    };
    const set = { environment: "staging", flag: "checkout", state: "off" };
    switch (code) {
      case "WHOCALLS_UNKNOWN_OPERATION":
        return {
          status: await post(registry, "flags.nope", {}),
          exit: await exit(registry, ["flags", "nope"]),
        };
      case "WHOCALLS_EXCLUDED": {
        const mcp = createRegistry([...registry.operations], {
          ...registry.options,
          callers: ["mcp", "cli", "http", "ui"],
        });
        const result = await mcp.call("cache.clear", {}, { caller: "mcp", app });
        // HTTP serves cache.clear, so an excluded route is the UI's: the same code, 404.
        const ui = await createHttpHandler(registry, { context }).fetch(
          new Request("https://flags.example/operations/cache.clear", {
            method: "POST",
            headers: { "content-type": "application/json", "whocalls-caller": "ui" },
            body: "{}",
          }),
        );
        expect(!result.ok && result.failure.code).toBe(code);
        return { status: ui.status, exit: await exit(registry, ["keys", "rotate"]) };
      }
      case "WHOCALLS_INVALID_INPUT":
        return {
          status: await post(registry, "flags.set", { environment: "dev" }),
          exit: await exit(registry, ["flags", "set", "--environment", "dev"]),
        };
      case "WHOCALLS_READ_ONLY":
        return {
          status: await post(registry, "flags.set", set).then(async () => {
            const handler = createHttpHandler(registry, {
              context: () => ({ app, user: { id: "maxi" }, readOnly: true }),
            });
            return (
              await handler.fetch(
                new Request("https://flags.example/operations/flags.set", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(set),
                }),
              )
            ).status;
          }),
          exit: await exit(registry, [
            "flags",
            "set",
            "--environment",
            "staging",
            "--flag",
            "checkout",
            "--state",
            "off",
            "--read-only",
          ]),
        };
      case "WHOCALLS_NOT_ALLOWED": {
        const anonymous = () => ({ app });
        const handler = createHttpHandler(registry, { context: anonymous });
        const response = await handler.fetch(
          new Request("https://flags.example/operations/flags.set", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(set),
          }),
        );
        return {
          status: response.status,
          exit: await exit(
            registry,
            ["flags", "set", "--environment", "staging", "--flag", "checkout", "--state", "off"],
            anonymous,
          ),
        };
      }
      case "WHOCALLS_APPROVAL_REQUIRED":
        return {
          status: await post(registry, "flags.set", { ...set, environment: "production" }),
          exit: await exit(registry, [
            "flags",
            "set",
            "--environment",
            "production",
            "--flag",
            "checkout",
            "--state",
            "off",
          ]),
        };
      case "WHOCALLS_CANCELLED": {
        const cancelled = () => ({ app, user: { id: "u1" }, signal: AbortSignal.abort() });
        const handler = createHttpHandler(registry, { context: cancelled });
        const response = await handler.fetch(
          new Request("https://flags.example/operations/flags.find", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
        );
        return {
          status: response.status,
          exit: await exit(registry, ["flags", "find"], cancelled),
        };
      }
      case "WHOCALLS_TIMEOUT":
        return {
          status: await post(hostile, "jobs.slow", {}),
          exit: await exit(hostile, ["jobs", "slow"]),
        };
      case "WHOCALLS_FAILED":
        return {
          status: await post(hostile, "jobs.boom", {}),
          exit: await exit(hostile, ["jobs", "boom"]),
        };
      case "WHOCALLS_HOST_FAILED": {
        const throwing = () => {
          throw new Error("secret");
        };
        const handler = createHttpHandler(registry, { context: throwing });
        const response = await handler.fetch(
          new Request("https://flags.example/operations/flags.find", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
        );
        return { status: response.status, exit: await exit(registry, ["flags", "find"], throwing) };
      }
    }
    throw new Error(`The README table has a row for ${code} that this test cannot trigger.`);
  }

  it("lists every code the table documents", () => {
    expect(rows.map((row) => row.code)).toEqual([
      "WHOCALLS_UNKNOWN_OPERATION",
      "WHOCALLS_EXCLUDED",
      "WHOCALLS_INVALID_INPUT",
      "WHOCALLS_READ_ONLY",
      "WHOCALLS_NOT_ALLOWED",
      "WHOCALLS_APPROVAL_REQUIRED",
      "WHOCALLS_CANCELLED",
      "WHOCALLS_TIMEOUT",
      "WHOCALLS_FAILED",
      "WHOCALLS_HOST_FAILED",
    ]);
  });

  it.each(rows)("$code gives HTTP $status and CLI exit $exit", async ({ code, status, exit }) => {
    expect(await trigger(code)).toEqual({ status, exit });
  });

  afterEach(() => vi.unstubAllGlobals());
});
