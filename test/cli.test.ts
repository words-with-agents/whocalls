import { PassThrough } from "node:stream";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, it, vi } from "vite-plus/test";
import { checkInterfaces } from "../src/check.ts";
import { createCli } from "../src/cli.ts";
import {
  createRegistry,
  defineOperation,
  OperationDefinitionError,
  type HostContext,
  type Registry,
} from "../src/index.ts";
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
  env = {},
  stdin = "",
  role = "operator",
  context = (app) => ({ app, user: { id: "u1" } }),
  flags = registry,
}: {
  tty?: boolean;
  env?: Record<string, string>;
  /** What a person types, or what a pipe sends. */
  stdin?: string;
  role?: App["role"];
  context?: (app: App) => HostContext<App>;
  flags?: Registry<App>;
} = {}): Harness {
  const app = createApp(role);
  let stdout = "";
  let stderr = "";
  const input = Object.assign(new PassThrough(), { isTTY: tty });
  input.end(stdin);
  const cli = createCli(flags, {
    context: () => context(app),
    io: {
      env,
      stdin: input,
      stdout: { write: (chunk) => void (stdout += chunk), isTTY: tty },
      stderr: { write: (chunk) => void (stderr += chunk), isTTY: tty },
    },
  });
  return { run: (...argv) => cli.run(argv), stdout: () => stdout, stderr: () => stderr, app };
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
    let stdout = "";
    const stdin = Object.assign(new PassThrough(), { isTTY: false });
    stdin.end('{"text":"from stdin","count":1}');
    const cli = createCli(echo, {
      context: () => ({ app: null }),
      io: {
        env: {},
        stdin,
        stdout: { write: (chunk) => void (stdout += chunk) },
        stderr: { write: () => undefined },
      },
    });
    const code = await cli.run(argv);
    return {
      code,
      body: JSON.parse(stdout) as { ok: boolean; output?: unknown; failure?: { why: string } },
    };
  }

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
    [["--nested", "{oops"], "--nested needs JSON"],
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

describe("running commands", () => {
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
    expect(
      await cli.run(
        "flags",
        "set",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
      ),
    ).toBe(0);
    expect(cli.stdout()).toContain("checkout is now off in staging.");
    expect(cli.stdout()).toContain("changed: yes");
    expect(cli.app.store.notices).toEqual(["checkout is off in staging."]);

    const again = harness({ tty: true });
    await again.run(
      "flags",
      "set",
      "--environment",
      "staging",
      "--flag",
      "checkout",
      "--state",
      "on",
    );
    expect(again.stdout()).toContain("changed: no");
  });

  it("prints --json on a terminal too, and it parses", async () => {
    const cli = harness({ tty: true });
    expect(
      await cli.run(
        "flags",
        "set",
        "--json",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
      ),
    ).toBe(0);
    expect(JSON.parse(cli.stdout())).toMatchObject({
      ok: true,
      operation: "flags.set",
      changed: "yes",
      message: "checkout is now off in staging.",
    });
  });

  it("fails with exit code 2 and the issues on invalid input", async () => {
    const cli = harness();
    expect(await cli.run("flags", "set", "--environment", "staging", "--flag", "checkout")).toBe(2);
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
    expect(
      await cli.run(
        "flags",
        "set",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
      ),
    ).toBe(1);
    expect(JSON.parse(cli.stdout()).failure).toMatchObject({ code: "WHOCALLS_NOT_ALLOWED" });
  });

  it("refuses writes in read-only mode and still reads", async () => {
    const cli = harness();
    expect(
      await cli.run(
        "--read-only",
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
    const refused = harness();
    expect(
      await refused.run(
        "flags",
        "set",
        "--read-only",
        "--environment",
        "staging",
        "--flag",
        "checkout",
        "--state",
        "off",
      ),
    ).toBe(1);
    expect(JSON.parse(refused.stdout()).failure.code).toBe("WHOCALLS_READ_ONLY");
    expect(refused.app.store.flags[0]?.state).toBe("on");
    const read = harness();
    expect(await read.run("flags", "find", "--read-only")).toBe(0);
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
