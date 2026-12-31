import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { checkInterfaces } from "../src/check.ts";
import { createCli, type CliOptions } from "../src/cli.ts";
import {
  createRegistry,
  defineOperation,
  OperationDefinitionError,
  type CliEntry,
  type HostContext,
  type Operation,
  type Registry,
} from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { exclusionOf } from "../src/registry.ts";
import { fakeIo, type FakeIoOptions } from "./fake-io.ts";
import { createApp, type App } from "./example/app.ts";
import { operations, registry } from "./example/registry.ts";

interface Harness {
  run(...argv: string[]): Promise<number>;
  stdout(): string;
  stderr(): string;
  app: App;
}

/** A terminal has every stream on a TTY; a script or a pipe has none. */
function harness({
  tty = false,
  env,
  stdin = "",
  role = "operator",
  context = (app) => ({ app, user: { id: "u1" } }),
  flags = registry,
  options = {},
}: FakeIoOptions & {
  role?: App["role"];
  context?: (app: App) => HostContext<App>;
  flags?: Registry<App>;
  options?: Omit<CliOptions<App>, "context">;
} = {}): Harness {
  const app = createApp(role);
  const { io, stdout, stderr } = fakeIo({ tty, stdin, env });
  const cli = createCli(flags, { ...options, context: () => context(app), io });
  return { run: (...argv) => cli.run(argv), stdout, stderr, app };
}

const agent = { AI_AGENT: "claude-code" };

describe("help", () => {
  it("lists the commands grouped by their first segment, with summaries", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("--help")).toBe(0);
    const text = cli.stdout();
    expect(text).toContain("flags 1.2.3");
    expect(text).toMatch(/^cache:\n {2}cache clear +Clears the flag cache/m);
    expect(text).toMatch(/^flags:\n(?: {2}flags .*\n)+/m);
    expect(text).toMatch(/flags find +Finds flags by name and environment\./);
    expect(text).toContain("--read-only");
    expect(text).not.toContain("flags mcp");
  });

  it("keeps a large command group in tools/list order without running its operations", async () => {
    const operation = defineOperation<App>();
    const input = toStandardJsonSchema(v.object({}));
    const run = vi.fn(() => ({}));
    const commands = Array.from({ length: 1_000 }, (_, i) =>
      operation({
        name: `ops.get${i}`,
        kind: "read",
        description: `Read item ${i}.`,
        input,
        mcp: { tool: `get_${i}`, title: `Get ${i}` },
        run,
      }),
    );
    const flags = createRegistry(commands, { ...registry.options, callers: ["cli", "mcp"] });
    const cli = harness({ tty: true, flags });
    expect(await cli.run("--help")).toBe(0);
    const names = [...cli.stdout().matchAll(/^  ops get(\d+) /gm)].map(
      (match) => `get_${match[1]}`,
    );
    expect(names).toHaveLength(commands.length);
    const server = createMcpServer(flags, { context: () => ({ app: cli.app }) });
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response).toMatchObject({ result: { tools: names.map((name) => ({ name })) } });
    expect(run).not.toHaveBeenCalled();
  });

  it("shows the commands under a group", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("flags")).toBe(0);
    expect(cli.stdout()).toContain("flags set");
    expect(cli.stdout()).not.toContain("keys rotate");
  });

  it("shows a command's flags, kind and description", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("flags", "set", "--help")).toBe(0);
    const text = cli.stdout();
    expect(text).toContain("Turns a flag on or off in one environment");
    expect(text).toContain("Kind: write.");
    expect(text).toContain("A person must approve it.");
    expect(text).toMatch(
      /--environment <staging\|production> +The environment the flag lives in\. Required\./,
    );
    expect(text).toContain("--state <on|off>");
    const find = harness({ tty: true });
    await find.run("flags", "find", "--help");
    expect(find.stdout()).toContain('Default: "".');
  });

  it("prints the version", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("--version")).toBe(0);
    expect(cli.stdout()).toContain("1.2.3");
  });
});

describe("flags from the input schema", () => {
  const operation = defineOperation<null>();
  const everything = operation({
    name: "types.echo",
    kind: "read",
    description: "Echoes its input.",
    input: toStandardJsonSchema(
      v.object({
        text: v.string(),
        count: v.optional(v.number()),
        rank: v.optional(v.pipe(v.number(), v.integer())),
        loud: v.optional(v.boolean()),
        mode: v.optional(v.picklist(["fast", "slow"])),
        tags: v.optional(v.array(v.string())),
        nested: v.optional(v.object({ a: v.number() })),
        firstName: v.optional(v.string()),
      }),
    ),
    run: (input) => input,
    cli: { positional: ["text"] },
    mcp: { tool: "echo", title: "Echo" },
  });
  const echo = createRegistry([everything], {
    name: "t",
    version: "1.0.0",
    callers: ["cli", "mcp"],
  });

  async function run(...argv: string[]) {
    const { io, stdout } = fakeIo({ stdin: '{"text":"from stdin","count":1}' });
    const cli = createCli(echo, { context: () => ({ app: null }), io });
    const code = await cli.run(argv);
    return {
      code,
      body: JSON.parse(stdout()) as { ok: boolean; output?: unknown; failure?: { why: string } },
    };
  }

  it("keeps piped output as JSON when a positional looks like a flag", async () => {
    const { code, body } = await run("types", "echo", "--", "--format");
    expect(code).toBe(0);
    expect(body).toMatchObject({ ok: true, output: { text: "--format" } });
  });

  it("types each flag and fills positionals", async () => {
    const { code, body } = await run(
      "types",
      "echo",
      "hello",
      "--count",
      "2.5",
      "--rank",
      "3",
      "--loud",
      "--mode",
      "slow",
      "--tags",
      "a",
      "--tags",
      "b",
      "--nested",
      '{"a":1}',
      "--first-name",
      "Ada",
    );
    expect(code).toBe(0);
    expect(body.output).toEqual({
      text: "hello",
      count: 2.5,
      rank: 3,
      loud: true,
      mode: "slow",
      tags: ["a", "b"],
      nested: { a: 1 },
      firstName: "Ada",
    });
  });

  it("negates a boolean flag", async () => {
    const { body } = await run("types", "echo", "x", "--no-loud");
    expect(body.output).toEqual({ text: "x", loud: false });
  });

  it("reads the whole input from stdin, and flags win over it", async () => {
    expect((await run("types", "echo", "--input", "-")).body.output).toEqual({
      text: "from stdin",
      count: 1,
    });
    expect((await run("types", "echo", "--input", "-", "--count", "9")).body.output).toEqual({
      text: "from stdin",
      count: 9,
    });
    expect((await run("types", "echo", "--input", '{"text":"inline"}')).body.output).toEqual({
      text: "inline",
    });
  });

  it.each([
    [["--count", "many"], "--count many is not a number."],
    [["--rank", "1.5"], "--rank 1.5 is not an integer."],
    [["--mode", "medium"], "--mode medium is not one of: fast, slow."],
    [["--nested", "{oops"], "--nested {oops is not JSON."],
    [["--input", "[1]"], "must be a JSON object"],
  ])("fails with exit code 2 on %j", async (flags, why) => {
    const { code, body } = await run("types", "echo", "x", ...flags);
    expect(code).toBe(2);
    expect(body.failure?.why).toContain(why);
  });

  it("refuses an input property that would take a global flag", () => {
    const clash = operation({
      name: "types.clash",
      kind: "read",
      description: "Takes a global flag.",
      input: toStandardJsonSchema(v.object({ json: v.boolean() })),
      run: () => null,
      mcp: { tool: "clash", title: "Clash" },
    });
    expect(() =>
      createCli(createRegistry([clash], { name: "t", version: "1.0.0", callers: ["cli", "mcp"] }), {
        context: () => ({ app: null }),
      }),
    ).toThrow('types.clash: the input property "json" would take the global flag --json.');
  });
});

/** A CLI over one read operation that answers its input, in a pipe so stdout is the Result. */
function echo(
  input: Operation["input"],
  entry: CliEntry = {},
  extra: Omit<CliOptions<null>, "context"> = {},
) {
  const operation = defineOperation<null>()({
    name: "types.echo",
    kind: "read",
    description: "Echoes its input.",
    input,
    run: (value) => value,
    cli: entry,
  });
  const echoes = createRegistry([operation], { name: "t", version: "1.0.0", callers: ["cli"] });
  /** On a terminal the CLI prints text; in a pipe stdout is the Result. */
  const cli = async (tty: boolean, argv: string[]) => {
    const { io, stdout } = fakeIo({ tty });
    const command = createCli(echoes, { ...extra, context: () => ({ app: null }), io });
    return { code: await command.run(argv), stdout: stdout() };
  };
  const run = async (...argv: string[]) => {
    const { code, stdout } = await cli(false, argv);
    return { code, body: JSON.parse(stdout) as { output?: unknown; failure?: { why: string } } };
  };
  const help = async (...argv: string[]) => (await cli(true, [...argv, "--help"])).stdout;
  return Object.assign(run, { help });
}

describe("flags from unions and nulls", () => {
  const run = echo(
    toStandardJsonSchema(
      v.object({
        label: v.optional(v.nullable(v.string())),
        count: v.optional(v.nullable(v.number())),
        size: v.optional(v.union([v.number(), v.boolean()])),
        id: v.optional(v.union([v.string(), v.number()])),
        tags: v.optional(v.array(v.string())),
      }),
    ),
  );

  it("passes null for the word null where the type admits it", async () => {
    expect((await run("types", "echo", "--label", "null", "--count", "null")).body.output).toEqual({
      label: null,
      count: null,
    });
    expect((await run("types", "echo", "--label", "text", "--count", "3")).body.output).toEqual({
      label: "text",
      count: 3,
    });
    expect((await run("types", "echo", "--tags", "null")).body.output).toEqual({ tags: ["null"] });
  });

  it("tries each scalar of a union without a string, and keeps the text of one with it", async () => {
    expect((await run("types", "echo", "--size", "12")).body.output).toEqual({ size: 12 });
    expect((await run("types", "echo", "--size", "true")).body.output).toEqual({ size: true });
    const wrong = await run("types", "echo", "--size", "big");
    expect(wrong.code).toBe(2);
    expect(wrong.body.failure?.why).toBe("--size big is not a number or true or false.");
    expect((await run("types", "echo", "--id", "12")).body.output).toEqual({ id: "12" });
  });

  it("keeps a comma inside one value of a list", async () => {
    expect((await run("types", "echo", "--tags", "a,b", "--tags", "c")).body.output).toEqual({
      tags: ["a,b", "c"],
    });
  });

  it("says in the help that the word null passes null where text is also allowed", async () => {
    const stdout = await run.help("types", "echo");
    expect(stdout).toMatch(/--label <string\|null> +The word null passes null\./);
    expect(stdout).toMatch(/--count <number\|null> *\n/);
  });

  it("merges the properties of an input that is one of several objects", async () => {
    const variants = echo(
      toStandardJsonSchema(
        v.union([
          v.object({ kind: v.literal("name"), value: v.string(), note: v.optional(v.string()) }),
          v.object({ kind: v.literal("size"), value: v.number() }),
        ]),
      ),
    );
    expect((await variants("types", "echo", "--kind", "size", "--value", "3")).body.output).toEqual(
      { kind: "size", value: 3 },
    );
    expect(
      (await variants("types", "echo", "--kind", "name", "--value", '"ada"', "--note", "x")).body
        .output,
    ).toEqual({ kind: "name", value: "ada", note: "x" });
    expect((await variants("types", "echo", "--kind", "age")).body.failure?.why).toBe(
      "--kind age is not one of: name, size.",
    );
    const stdout = await variants.help("types", "echo");
    expect(stdout).toMatch(/--kind <name\|size> +Required\./);
    expect(stdout).toMatch(/--value <json> +Required\./);
    expect(stdout).toMatch(/--note <string> *\n/);
  });
});

describe("running commands", () => {
  const checkoutInStaging = ["--environment", "staging", "--flag", "checkout"];

  it("prints a read for a person, and the Result as JSON in a pipe", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("flags", "find", "--query", "dark")).toBe(0);
    expect(cli.stdout()).toContain('"flag": "dark-mode"');
    expect(cli.stdout()).not.toContain("changed:");

    const piped = harness();
    expect(await piped.run("flags", "find", "--query", "dark")).toBe(0);
    expect(JSON.parse(piped.stdout())).toMatchObject({
      ok: true,
      operation: "flags.find",
      changed: "no",
      output: { flags: [{ flag: "dark-mode", environment: "production", state: "off" }] },
    });
  });

  it("shows what a write changed", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("flags", "set", ...checkoutInStaging, "--state", "off")).toBe(0);
    expect(cli.stdout()).toContain("checkout is now off in staging.");
    expect(cli.stdout()).toContain("changed: yes");
    expect(cli.app.store.notices).toEqual(["checkout is off in staging."]);

    const again = harness({ tty: true });
    await again.run("flags", "set", ...checkoutInStaging, "--state", "on");
    expect(again.stdout()).toContain("changed: no");
  });

  it("prints --json on a terminal too, and it parses", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("flags", "set", "--json", ...checkoutInStaging, "--state", "off")).toBe(0);
    expect(JSON.parse(cli.stdout())).toMatchObject({
      ok: true,
      operation: "flags.set",
      changed: "yes",
      message: "checkout is now off in staging.",
    });
  });

  it("fails with exit code 2 and the issues on invalid input", async () => {
    const cli = harness();
    expect(await cli.run("flags", "set", ...checkoutInStaging)).toBe(2);
    expect(JSON.parse(cli.stdout())).toMatchObject({
      ok: false,
      changed: "no",
      failure: { code: "WHOCALLS_INVALID_INPUT" },
    });
  });

  it("fails with exit code 1 on a handler's failure, whatever its HTTP status", async () => {
    const cli = harness({ tty: true });
    expect(
      await cli.run("flags", "set", "--environment", "staging", "--flag", "nope", "--state", "on"),
    ).toBe(1);
    expect(cli.stderr()).toContain('There is no flag "nope" in staging.');
    expect(cli.stderr()).toContain("Find the flag's name with flags.find.");
  });

  it("reports a refusal by the registry", async () => {
    const cli = harness({ role: "viewer" });
    expect(await cli.run("flags", "set", ...checkoutInStaging, "--state", "off")).toBe(1);
    expect(JSON.parse(cli.stdout()).failure).toMatchObject({ code: "WHOCALLS_NOT_ALLOWED" });
  });

  it.each([
    ["--read-only", "flags", "set"],
    ["flags", "set", "--read-only"],
  ])("refuses writes in read-only mode and still reads: %j", async (...command) => {
    const refused = harness();
    expect(await refused.run(...command, ...checkoutInStaging, "--state", "off")).toBe(1);
    expect(JSON.parse(refused.stdout()).failure.code).toBe("WHOCALLS_READ_ONLY");
    expect(refused.app.store.flags[0]?.state).toBe("on");
    const read = harness();
    expect(await read.run("flags", "find", "--read-only")).toBe(0);
  });

  it("ends once the audit writes of the command and its nested calls have landed", async () => {
    const landed: string[] = [];
    const cli = harness({
      flags: createRegistry(operations, {
        ...registry.options,
        onCall: async ({ result }) => {
          await new Promise((resolve) => setImmediate(resolve));
          landed.push(result.operation);
        },
      }),
    });
    expect(await cli.run("flags", "set", ...checkoutInStaging, "--state", "off")).toBe(0);
    expect(landed).toEqual(["notices.post", "flags.set"]);
  });
});

describe("unknown commands and flags", () => {
  it("suggests the nearest command", async () => {
    const cli = harness();
    expect(await cli.run("flags", "sett", "--state", "on")).toBe(2);
    const body = JSON.parse(cli.stdout());
    expect(body.failure.why).toBe("flags sett is not a command.");
    expect(body.failure.fix).toMatch(/^Did you mean flags set,/);
  });

  it("asks for the program name when it is the group the command needs", async () => {
    const cli = harness();
    expect(await cli.run("find", "--state", "on")).toBe(2);
    const body = JSON.parse(cli.stdout());
    expect(body.failure.why).toBe("find is not a command.");
    expect(body.failure.fix).toBe("Run `flags flags find`.");
  });

  it("suggests the longest command when the program name was dropped", async () => {
    const operation = defineOperation<App>();
    const flags = createRegistry(
      ["flags.config", "flags.config.show"].map((name) =>
        operation({
          name,
          kind: "read",
          description: "Reads configuration.",
          input: toStandardJsonSchema(v.object({})),
          run: () => ({}),
        }),
      ),
      { ...registry.options, callers: ["cli"] },
    );
    const cli = harness({ flags });
    expect(await cli.run("config", "show")).toBe(2);
    expect(JSON.parse(cli.stdout()).failure.fix).toBe("Run `flags flags config show`.");
  });

  it("suggests the nearest flag", async () => {
    const cli = harness();
    expect(await cli.run("flags", "find", "--envirnment", "staging")).toBe(2);
    const body = JSON.parse(cli.stdout());
    expect(body.failure.why).toContain("Unknown option '--envirnment'");
    expect(body.failure.fix).toBe("Did you mean --environment?");
  });

  it("fails on an extra positional", async () => {
    const cli = harness();
    expect(await cli.run("flags", "find", "dark")).toBe(2);
    expect(JSON.parse(cli.stdout()).failure.why).toContain("takes no positional arguments");
  });
});

describe("approval", () => {
  const production = [
    "flags",
    "set",
    "--environment",
    "production",
    "--flag",
    "checkout",
    "--state",
    "off",
  ];

  it("runs after a person answers yes at the prompt", async () => {
    const cli = harness({ tty: true, stdin: "y\n" });
    expect(await cli.run(...production)).toBe(0);
    expect(cli.stderr()).toContain("Run flags set? (y/N)");
    expect(cli.app.store.flags[1]?.state).toBe("off");
  });

  it("does not run after a person answers no", async () => {
    const cli = harness({ tty: true, stdin: "n\n" });
    expect(await cli.run(...production)).toBe(1);
    expect(cli.stderr()).toContain("WHOCALLS_APPROVAL_REQUIRED");
    expect(cli.stderr()).toContain("Run it again and answer y at the prompt.");
    expect(cli.app.store.flags[1]?.state).toBe("on");
  });

  it("takes --yes without a question in a terminal", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run(...production, "--yes")).toBe(0);
    expect(cli.stderr()).not.toContain("(y/N)");
    expect(cli.app.store.flags[1]?.state).toBe("off");
  });

  it("takes --yes in a script a person wrote", async () => {
    const cli = harness();
    expect(await cli.run(...production, "--yes")).toBe(0);
    expect(cli.app.store.flags[1]?.state).toBe("off");
  });

  it("fails in a script without --yes, and says how to run it", async () => {
    const cli = harness();
    expect(await cli.run(...production)).toBe(1);
    const { failure } = JSON.parse(cli.stdout());
    expect(failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
    expect(failure.fix).toContain("pass --yes in a script a person wrote");
    expect(failure.fix).toContain("https://flags.example/approve?operation=flags.set");
    expect(cli.app.store.flags[1]?.state).toBe("on");
  });

  it("never lets an agent approve with --yes", async () => {
    const cli = harness({ env: agent });
    expect(await cli.run(...production, "--yes")).toBe(1);
    expect(cli.stdout()).toContain("WHOCALLS_APPROVAL_REQUIRED");
    expect(cli.app.store.flags[1]?.state).toBe("on");
  });

  it("asks before a destructive operation that needs no approval, and not for a dry run", async () => {
    const declined = harness({ tty: true, stdin: "n\n" });
    expect(await declined.run("cache", "clear")).toBe(1);
    expect(declined.app.store.cacheClears).toBe(0);

    const approved = harness({ tty: true, stdin: "y\n" });
    expect(await approved.run("cache", "clear")).toBe(0);
    expect(approved.app.store.cacheClears).toBe(1);

    const dryRun = harness();
    expect(await dryRun.run("cache", "clear", "--dry-run")).toBe(0);
    expect(dryRun.app.store.cacheClears).toBe(0);

    const script = harness();
    expect(await script.run("cache", "clear")).toBe(1);
  });

  it("does not ask when read-only mode refuses it anyway", async () => {
    const cli = harness();
    expect(await cli.run("cache", "clear", "--read-only")).toBe(1);
    expect(JSON.parse(cli.stdout()).failure.code).toBe("WHOCALLS_READ_ONLY");
  });

  it("never sets confirmedByPerson on its own", async () => {
    const calls = vi.spyOn(registry, "call");
    const cli = harness({ env: agent });
    await cli.run("flags", "find");
    expect(calls.mock.calls[0]?.[2]).toMatchObject({ caller: "cli" });
    expect(calls.mock.calls[0]?.[2].confirmedByPerson).toBeUndefined();
    calls.mockRestore();
  });
});

describe("the operations stay with the check", () => {
  it("serves one command per operation the CLI does not exclude", () => {
    const cli = createCli(registry, { context: () => ({ app: createApp() }) });
    expect(cli.surface()).toEqual([
      { id: "flags find", operations: ["flags.find"] },
      { id: "flags set", operations: ["flags.set"] },
      { id: "notices post", operations: ["notices.post"] },
      { id: "flags export", operations: ["flags.export"] },
      { id: "cache clear", operations: ["cache.clear"] },
      { id: "keys rotate", operations: ["keys.rotate"] },
    ]);
  });

  it("is what the check reads", () => {
    const cli = createCli(registry, { context: () => ({ app: createApp() }) });
    const { problems } = checkInterfaces(registry, { cli: cli.surface() });
    expect(problems.filter((problem) => problem.caller === "cli")).toEqual([]);
  });
});

describe("mcp", () => {
  it("serves the registry over stdio when the registry serves mcp", async () => {
    const stdio = vi.fn(async () => undefined);
    const cli = createCli(registry, {
      context: () => ({ app: createApp() }),
      mcp: { stdio },
    });
    expect(await cli.run(["mcp"])).toBe(0);
    expect(stdio).toHaveBeenCalledOnce();
    expect(cli.surface().some(({ id }) => id === "mcp")).toBe(false);
  });

  it("prints help and version for mcp instead of starting stdio", async () => {
    const stdio = vi.fn(async () => undefined);
    const help = harness({ tty: true, options: { mcp: { stdio } } });
    expect(await help.run("mcp", "--help")).toBe(0);
    expect(help.stdout()).toContain("flags mcp: Serves the operations over MCP on stdio.");
    expect(help.stdout()).toContain("Usage: flags mcp [flags]");
    expect(stdio).not.toHaveBeenCalled();

    const leadingHelp = harness({ tty: true, options: { mcp: { stdio } } });
    expect(await leadingHelp.run("--help", "mcp")).toBe(0);
    expect(leadingHelp.stdout()).toContain("flags mcp: Serves the operations over MCP on stdio.");
    expect(stdio).not.toHaveBeenCalled();

    const ver = harness({ tty: true, options: { mcp: { stdio } } });
    expect(await ver.run("mcp", "--version")).toBe(0);
    expect(ver.stdout()).toContain("1.2.3");
    expect(stdio).not.toHaveBeenCalled();
  });

  it("rejects unknown flags and positional arguments on mcp instead of starting stdio", async () => {
    const stdio = vi.fn(async () => undefined);
    const badFlag = harness({ tty: true, options: { mcp: { stdio } } });
    expect(await badFlag.run("mcp", "--port", "3000")).toBe(2);
    expect(badFlag.stderr()).toContain("Unknown option '--port'");
    expect(stdio).not.toHaveBeenCalled();

    const badFormat = harness({ tty: true, options: { mcp: { stdio } } });
    expect(await badFormat.run("mcp", "--format", "yaml")).toBe(2);
    expect(badFormat.stderr()).toContain("--format yaml is not a format");
    expect(stdio).not.toHaveBeenCalled();

    const extraArg = harness({ tty: true, options: { mcp: { stdio } } });
    expect(await extraArg.run("mcp", "status")).toBe(2);
    expect(extraArg.stderr()).toContain("mcp takes no positional arguments");
    expect(stdio).not.toHaveBeenCalled();
  });

  it("rejects invalid --format or --max-chars before calling a write handler", async () => {
    const piped = harness();
    expect(
      await piped.run(
        "flags",
        "set",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
        "--format",
        "yaml",
      ),
    ).toBe(2);
    expect(piped.app.store.flags[0]?.state).toBe("on");
    expect(piped.app.store.notices).toEqual([]);
    expect(JSON.parse(piped.stdout())).toMatchObject({
      ok: false,
      failure: { why: expect.stringContaining("--format yaml is not a format") },
    });

    const badBudget = harness();
    expect(
      await badBudget.run(
        "flags",
        "set",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
        "--json",
        "--max-chars",
        "nope",
      ),
    ).toBe(2);
    expect(badBudget.app.store.flags[0]?.state).toBe("on");
    expect(JSON.parse(badBudget.stdout())).toMatchObject({
      ok: false,
      failure: { why: expect.stringContaining("--max-chars") },
    });

    const terminal = harness({ tty: true });
    expect(
      await terminal.run(
        "--format",
        "yaml",
        "flags",
        "set",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
      ),
    ).toBe(2);
    expect(terminal.app.store.flags[0]?.state).toBe("on");
    expect(terminal.stderr()).toContain("--format yaml is not a format");
  });

  it("is not a command without an MCP server", async () => {
    const cli = harness();
    expect(await cli.run("mcp")).toBe(2);
  });
});

describe("what the host may not decide", () => {
  const production = ["flags", "set", "--environment", "production", "--flag", "checkout"];

  it("drops confirmedByPerson from the host context", async () => {
    const cli = harness({
      context: (app) => ({ app, confirmedByPerson: true }) as HostContext<App>,
    });
    expect(await cli.run(...production, "--state", "off")).toBe(1);
    expect(JSON.parse(cli.stdout()).failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
    expect(cli.app.store.flags[1]?.state).toBe("on");
  });

  it("fails with WHOCALLS_HOST_FAILED and exit 1 when context or allow throws, without the message", async () => {
    const throwing = harness({
      context: () => {
        throw new Error("token sk-123");
      },
    });
    expect(await throwing.run("flags", "find")).toBe(1);
    expect(JSON.parse(throwing.stdout())).toMatchObject({
      ok: false,
      operation: "flags.find",
      changed: "no",
      failure: { code: "WHOCALLS_HOST_FAILED" },
    });
    expect(throwing.stdout() + throwing.stderr()).not.toContain("sk-123");

    const denying = createRegistry(operations, {
      ...registry.options,
      allow: () => {
        throw new Error("token sk-123");
      },
    });
    const cli = harness({ flags: denying });
    expect(await cli.run("flags", "find")).toBe(1);
    expect(JSON.parse(cli.stdout()).failure.code).toBe("WHOCALLS_HOST_FAILED");
    expect(await harness({ flags: denying }).run("--help")).toBe(1);
  });
});

describe("help follows allow and read-only mode", () => {
  it("lists only the commands this person may run", async () => {
    const viewer = harness({ tty: true, role: "viewer" });
    expect(await viewer.run("--help")).toBe(0);
    expect(viewer.stdout()).toContain("flags find");
    expect(viewer.stdout()).not.toContain("flags set");
  });

  it("hides writes with --read-only, but not one a dry run makes read-only", async () => {
    const cli = harness({ tty: true });
    expect(await cli.run("--help", "--read-only")).toBe(0);
    expect(cli.stdout()).toContain("flags find");
    expect(cli.stdout()).toContain("cache clear");
    expect(cli.stdout()).not.toContain("flags set");
    expect(cli.stdout()).not.toContain("keys rotate");
  });

  it("checks only the operations of the group it shows", async () => {
    const checked: string[] = [];
    const counted = createRegistry(operations, {
      ...registry.options,
      allow: (_ctx, op) => {
        checked.push(op.name);
        if (op.name === "cache.clear") throw new Error("permissions unavailable");
        return op.name === "flags.set" ? { needs: "admin" } : true;
      },
    });
    const flagCommands = operations
      .filter((op) => op.name.startsWith("flags.") && exclusionOf(op, "cli") === undefined)
      .map((op) => op.name);
    for (const argv of [["flags"], ["flags", "--help"]]) {
      const cli = harness({ tty: true, flags: counted });
      expect(await cli.run(...argv)).toBe(0);
      expect(cli.stdout()).toContain("flags find");
      expect(cli.stdout()).not.toContain("flags set");
      expect(checked.splice(0)).toEqual(flagCommands);
    }
    expect(await harness({ tty: true, flags: counted }).run("--help")).toBe(1);
  });
});

describe("approval edge cases", () => {
  it("shows the issues of invalid input to a destructive command without asking", async () => {
    const cli = harness({ tty: true, stdin: "y\n" });
    expect(await cli.run("cache", "clear", "--input", '{"dryRun":"yes"}')).toBe(2);
    expect(cli.stderr()).toContain("WHOCALLS_INVALID_INPUT");
    expect(cli.stderr()).not.toContain("(y/N)");
    expect(cli.app.store.cacheClears).toBe(0);
  });

  it("shows a host's own refusal without asking, since an answer would not change it", async () => {
    const gated = createRegistry(operations, {
      ...registry.options,
      approval: { check: () => ({ code: "FROZEN", why: "Releases are frozen." }) },
    });
    const cli = harness({ tty: true, stdin: "y\n", flags: gated });
    const set = ["--environment", "production", "--flag", "checkout", "--state", "off"];
    expect(await cli.run("flags", "set", ...set)).toBe(1);
    expect(cli.stderr()).toContain("Releases are frozen.");
    expect(cli.stderr()).not.toContain("(y/N)");
    expect(cli.app.store.flags[1]?.state).toBe("on");
  });

  it("does not run a write again after a nested approval, so its side effect happens once", async () => {
    const operation = defineOperation<App>();
    const send = operation({
      name: "notices.send",
      kind: "write",
      description: "Sends the latest notice to every subscriber.",
      input: toStandardJsonSchema(v.object({})),
      approval: () => true,
      run: () => ({ sent: true }),
      report: () => "Sent the notice.",
    });
    const publish = operation({
      name: "notices.publish",
      kind: "write",
      description: "Posts a notice, then sends it to every subscriber.",
      input: toStandardJsonSchema(v.object({})),
      run: async (_input, ctx) => {
        ctx.app.store.notices.push("published");
        await ctx.call(send, {});
        return { published: true };
      },
      report: () => "Published the notice.",
    });
    const flags = createRegistry([publish, send], { ...registry.options, callers: ["cli"] });
    const cli = harness({ flags });
    expect(await cli.run("notices", "publish", "--yes")).toBe(1);
    expect(JSON.parse(cli.stdout())).toMatchObject({ changed: "unknown" });
    expect(cli.app.store.notices).toEqual(["published"]);
  });
});

describe("createCli", () => {
  it("throws for a cli.positional that names no input property", () => {
    const operation = defineOperation<App>();
    const lookup = operation({
      name: "flags.lookup",
      kind: "read",
      description: "Looks up one flag by its name.",
      input: toStandardJsonSchema(
        v.object({ flag: v.pipe(v.string(), v.description("The flag name.")) }),
      ),
      run: (input) => ({ flag: input.flag }),
      cli: { positional: ["flg"] },
    });
    const flags = createRegistry([lookup], { ...registry.options, callers: ["cli"] });
    expect(() => createCli(flags, { context: () => ({ app: createApp() }) })).toThrow(
      OperationDefinitionError,
    );
  });
});

describe("optional positionals", () => {
  const run = echo(
    toStandardJsonSchema(v.object({ project: v.optional(v.string()), key: v.string() })),
    { positional: ["project", "key"] },
  );

  it.each([
    [["k1"], { key: "k1" }],
    [["p", "k"], { project: "p", key: "k" }],
    [["p", "--key", "k"], { project: "p", key: "k" }],
    [["--input", '{"key":"k"}', "p"], { project: "p", key: "k" }],
  ])("fills the required ones first, then the optional ones: %j", async (args, output) => {
    expect((await run("types", "echo", ...args)).body.output).toEqual(output);
  });

  it("fails on a word with no positional left, and shows which are optional", async () => {
    const extra = await run("types", "echo", "p", "--key", "k", "more");
    expect(extra.code).toBe(2);
    expect(extra.body.failure?.why).toBe(
      "types echo takes 1 positional argument (project), and got 2.",
    );
    expect(await run.help("types", "echo")).toContain(
      "Usage: t types echo [project] <key> [flags]",
    );
  });
});

describe("host flags", () => {
  type Seen = { url?: string; staging?: boolean };
  const operation = defineOperation<Seen>();
  const read = (name: string, input: Operation["input"]) =>
    operation({
      name,
      kind: "read",
      description: "Answers its input and the host flags.",
      input,
      run: (value, ctx) => ({ input: value, flags: ctx.app }),
    });
  const hosted = createRegistry(
    [
      read("pages.list", toStandardJsonSchema(v.object({ team: v.optional(v.string()) }))),
      read("scans.submit", toStandardJsonSchema(v.object({ url: v.optional(v.string()) }))),
    ],
    { name: "t", version: "1.0.0", callers: ["cli"] },
  );
  const flags = {
    url: { type: "string", placeholder: "origin", description: "The app to call." },
    staging: { type: "boolean", description: "Call the staging app." },
  } as const;

  async function run(tty: boolean, ...argv: string[]) {
    const { io, stdout, stderr } = fakeIo({ tty });
    const cli = createCli(hosted, {
      flags,
      context: (values) => {
        expectTypeOf(values).toEqualTypeOf<{ url?: string; staging?: boolean }>();
        return { app: values };
      },
      io,
    });
    return { code: await cli.run(argv), stdout: stdout(), stderr: stderr() };
  }
  const output = async (...argv: string[]) => JSON.parse((await run(false, ...argv)).stdout).output;

  it.each([
    [["--url", "https://a.example", "pages", "list", "--team", "x"]],
    [["pages", "--url=https://a.example", "list", "--team", "x"]],
    [["pages", "list", "--team", "x", "--url", "https://a.example"]],
  ])("reads a host flag before, between or after the command words: %j", async (argv) => {
    expect(await output(...argv)).toEqual({
      input: { team: "x" },
      flags: { url: "https://a.example" },
    });
  });

  it("gives a flag after the command words to the input property of the same name", async () => {
    expect(
      await output("--url", "https://a.example", "scans", "submit", "--url", "https://b.example"),
    ).toEqual({ input: { url: "https://b.example" }, flags: { url: "https://a.example" } });
    expect(await output("scans", "submit", "--url", "https://b.example")).toEqual({
      input: { url: "https://b.example" },
      flags: {},
    });
  });

  it("takes host booleans and global switches before the command words", async () => {
    expect(await output("--staging", "pages", "list")).toEqual({
      input: {},
      flags: { staging: true },
    });
    const json = await run(true, "--json", "pages", "list");
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, operation: "pages.list" });
    expect(await output("--no-input", "--no-staging", "pages", "list")).toEqual({
      input: {},
      flags: { staging: false },
    });
  });

  it("fails on an unknown flag before the command words instead of guessing", async () => {
    const unknown = await run(false, "--team", "x", "pages", "list");
    expect(unknown.code).toBe(2);
    expect(JSON.parse(unknown.stdout).failure.why).toContain("Unknown option '--team'");
  });

  it("lists the host flags in the help, and where one goes when an input takes its name", async () => {
    const root = await run(true, "--help");
    expect(root.stdout).toMatch(/--url <origin> +The app to call\./);
    expect(root.stdout).toMatch(/--staging +Call the staging app\./);
    const submit = await run(true, "scans", "submit", "--help");
    expect(submit.stdout).toContain(
      "The app to call. Put it before `scans submit`: after it, --url is the input.",
    );
  });

  it.each(["json", "timeout", "input"])(
    "throws for a host flag named like the global --%s",
    (name) => {
      expect(() =>
        createCli(hosted, {
          flags: { [name]: { type: "string", description: "Clashes." } },
          context: () => ({ app: {} }),
        }),
      ).toThrow(OperationDefinitionError);
    },
  );
});

describe("--timeout", () => {
  const operation = defineOperation<null>();
  /** Answers after `ms`, or throws when the call's signal aborts first. */
  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<{ waited: number }>((resolve, reject) => {
      const timer = setTimeout(() => resolve({ waited: ms }), ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });
  const slow = createRegistry(
    [
      operation({
        name: "jobs.status",
        kind: "read",
        description: "Waits, then answers.",
        input: toStandardJsonSchema(v.object({ ms: v.number() })),
        run: ({ ms }, ctx) => wait(ms, ctx.signal),
      }),
      operation({
        name: "jobs.run",
        kind: "write",
        description: "Waits, then answers.",
        input: toStandardJsonSchema(v.object({ ms: v.number() })),
        run: ({ ms }, ctx) => wait(ms, ctx.signal),
        report: () => "Ran.",
      }),
    ],
    { name: "t", version: "1.0.0", callers: ["cli"], timeoutMs: 20 },
  );

  async function run(...argv: string[]) {
    const { io, stdout } = fakeIo();
    const code = await createCli(slow, { context: () => ({ app: null }), io }).run(argv);
    return { code, body: JSON.parse(stdout()) };
  }

  it("stops the call earlier than the registry's limit, with an honest changed", async () => {
    expect(await run("jobs", "status", "--ms", "15", "--timeout", "5")).toMatchObject({
      code: 1,
      body: { ok: false, changed: "no", failure: { code: "WHOCALLS_TIMEOUT" } },
    });
    expect(await run("jobs", "run", "--ms", "15", "--timeout", "5")).toMatchObject({
      code: 1,
      body: { ok: false, changed: "unknown", failure: { code: "WHOCALLS_TIMEOUT" } },
    });
  });

  it("waits longer than the registry's limit", async () => {
    expect((await run("jobs", "status", "--ms", "40")).body.failure.code).toBe("WHOCALLS_TIMEOUT");
    expect(await run("jobs", "status", "--ms", "40", "--timeout", "500")).toMatchObject({
      code: 0,
      body: { ok: true, output: { waited: 40 } },
    });
  });

  it.each(["0", "1.5", "soon", "2147483648"])(
    "fails with exit code 2 on --timeout %s",
    async (raw) => {
      const { code, body } = await run("jobs", "status", "--ms", "1", "--timeout", raw);
      expect(code).toBe(2);
      expect(body.failure.why).toContain(`--timeout ${raw} is not a whole number of milliseconds`);
    },
  );
});

describe("the approval prompt", () => {
  it("asks the host's question, which can name where the call runs", async () => {
    const cli = harness({
      tty: true,
      stdin: "y\n",
      options: {
        approvalMessage: ({ operation, input, app }) =>
          `${operation.name} turns ${String(input.flag)} ${String(input.state)} for ${app.role}. Continue?`,
      },
    });
    const set = ["--environment", "production", "--flag", "checkout", "--state", "off"];
    expect(await cli.run("flags", "set", ...set)).toBe(0);
    expect(cli.stderr()).toContain("flags.set turns checkout off for operator. Continue? (y/N)");
    expect(cli.stderr()).not.toContain("Run flags set?");
  });
});

describe("cli.exitCode", () => {
  const run = echo(toStandardJsonSchema(v.object({ linked: v.boolean() })), {
    exitCode: (output) =>
      typeof output === "object" && output !== null && "linked" in output && output.linked ? 0 : 1,
  });

  it("exits with the code a successful answer asks for, and the Result stays ok", async () => {
    expect(await run("types", "echo", "--linked")).toMatchObject({
      code: 0,
      body: { ok: true, output: { linked: true } },
    });
    expect(await run("types", "echo", "--no-linked")).toMatchObject({
      code: 1,
      body: { ok: true, output: { linked: false } },
    });
  });
});

describe("--input @file", () => {
  it("reads a relative path from the host's cwd", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whocalls-"));
    await writeFile(join(dir, "input.json"), JSON.stringify({ text: "from a file" }));
    const run = echo(toStandardJsonSchema(v.object({ text: v.string() })), {}, { cwd: dir });
    expect((await run("types", "echo", "--input", "@input.json")).body.output).toEqual({
      text: "from a file",
    });
  });
});

describe("a CLI inside a bigger one", () => {
  const operation = defineOperation<null>();
  const answer = (name: string, command?: string[]) =>
    operation({
      name,
      kind: "read",
      description: `Answers ${name}.`,
      input: toStandardJsonSchema(v.object({})),
      run: () => ({ name }),
      ...(command ? { cli: { command } } : {}),
    });
  const account = createRegistry(
    [
      answer("account.whoami", ["whoami"]),
      answer("apps.show", ["apps"]),
      answer("apps.list"),
      answer("teams.list"),
    ],
    { name: "t", version: "1.0.0", callers: ["cli"] },
  );
  const cli = (tty = false) => {
    const { io, stdout } = fakeIo({ tty });
    const created = createCli(account, {
      flags: { url: { type: "string", description: "The app." } },
      groups: { apps: "Manage the apps.", teams: "Manage the teams." },
      context: () => ({ app: null }),
      io,
    });
    return Object.assign(created, { stdout });
  };

  it.each([
    [["whoami"], true],
    [["apps"], true],
    [["apps", "list", "--json"], true],
    [["teams"], true],
    [["--url", "https://a.example", "teams", "list"], true],
    [["--format", "json", "teams", "list"], true],
    [["--no-color", "teams", "list"], true],
    [["deploy"], false],
    [["--help"], false],
    [[], false],
  ])("matches %j: %s", (argv, matches) => {
    expect(cli().matches(argv)).toBe(matches);
  });

  it("runs a command when global string flags or --no-color appear before the command words", async () => {
    const withFormat = cli();
    expect(await withFormat.run(["--format", "json", "teams", "list"])).toBe(0);
    expect(JSON.parse(withFormat.stdout()).output).toEqual({ name: "teams.list" });

    const withColor = cli();
    expect(await withColor.run(["--no-color", "apps", "list"])).toBe(0);
    expect(JSON.parse(withColor.stdout()).output).toEqual({ name: "apps.list" });

    const unknownAfterFormat = cli();
    expect(await unknownAfterFormat.run(["--format", "json", "deploy"])).toBe(2);
    expect(JSON.parse(unknownAfterFormat.stdout()).failure.why).toBe("deploy is not a command.");
  });

  it.each([
    [["whoami"], "account.whoami"],
    [["apps"], "apps.show"],
    [["apps", "list"], "apps.list"],
  ])("runs a one-word command and a command named like its group: %j", async (argv, name) => {
    const run = cli();
    expect(await run.run(argv)).toBe(0);
    expect(JSON.parse(run.stdout()).output).toEqual({ name });
  });

  it("calls a mistyped word after a command that is also a group an unknown command", async () => {
    const run = cli();
    expect(await run.run(["apps", "lst"])).toBe(2);
    expect(JSON.parse(run.stdout()).failure.why).toBe("apps lst is not a command.");
  });

  it("describes each group in the help", async () => {
    const root = cli(true);
    expect(await root.run(["--help"])).toBe(0);
    expect(root.stdout()).toMatch(/^Commands:\n {2}whoami +Answers account\.whoami\./m);
    expect(root.stdout()).toMatch(
      /^apps: Manage the apps\.\n {2}apps +Answers apps\.show\.\n {2}apps list/m,
    );
    const group = cli(true);
    expect(await group.run(["teams"])).toBe(0);
    expect(group.stdout()).toContain("Manage the teams.");
  });
});
