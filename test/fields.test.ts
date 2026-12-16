// The definition fields that shape how one interface presents an operation: cli.format,
// cli.default, mcp.format, longRunning and openWorld, and the tool a hand-written server builds.
import { PassThrough } from "node:stream";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, it, vi } from "vite-plus/test";
import { checkInterfaces, mcpSurface } from "../src/check.ts";
import { createCli } from "../src/cli.ts";
import {
  createRegistry,
  defineOperation,
  OperationDefinitionError,
  type Operation,
} from "../src/index.ts";
import { createMcpServer, toolHints, toolOf, type McpTool } from "../src/mcp.ts";

const operation = defineOperation<{ jobs: string[] }>();
const empty = toStandardJsonSchema(v.object({}));

const listJobs = operation({
  name: "jobs.list",
  kind: "read",
  description: "Lists the queued jobs.",
  input: empty,
  run: (_, ctx) => ({ jobs: ctx.app.jobs }),
  openWorld: false,
  cli: { default: true, format: (output) => output.jobs.map((job) => `- ${job}`).join("\n") },
  mcp: { tool: "list_jobs", title: "List jobs", format: (output) => `${output.jobs.length} jobs.` },
});

const addJob = operation({
  name: "jobs.add",
  kind: "write",
  additive: true,
  description: "Queues a job.",
  input: toStandardJsonSchema(
    v.object({ job: v.pipe(v.string(), v.description("The job to queue.")) }),
  ),
  run: (input, ctx) => {
    ctx.app.jobs.push(input.job);
    return { queued: ctx.app.jobs.length };
  },
  report: (_, input) => `Queued ${input.job}.`,
  cli: { positional: ["job"] },
  mcp: { tool: "add_job", title: "Add a job" },
});

const importJobs = operation({
  name: "jobs.import",
  kind: "write",
  description: "Imports jobs from the upstream scheduler.",
  input: empty,
  longRunning: true,
  openWorld: true,
  run: (_, ctx) =>
    new Promise<{ imported: number }>((resolve) => {
      const timer = setTimeout(() => resolve({ imported: 3 }), 40);
      ctx.signal.addEventListener("abort", () => clearTimeout(timer));
    }),
  report: (output) => `Imported ${output.imported} jobs.`,
  mcp: { catalog: true, format: (output) => `${output.imported} new jobs.` },
});

const slowRead = operation({
  name: "jobs.count",
  kind: "read",
  description: "Counts the jobs slowly.",
  input: empty,
  run: () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 40)),
  mcp: { catalog: true },
});

const operations = [listJobs, addJob, importJobs, slowRead] as const;
const registry = createRegistry(operations, {
  name: "jobs",
  version: "1.0.0",
  callers: ["cli", "mcp"],
  timeoutMs: 20,
});
const ctx = { caller: "mcp", app: { jobs: ["build"] } };

function cli(tty = false) {
  let stdout = "";
  let stderr = "";
  const stdin = Object.assign(new PassThrough(), { isTTY: tty });
  stdin.end();
  const app = { jobs: ["build", "deploy"] };
  const options = {
    context: () => ({ app }),
    io: {
      env: {},
      stdin,
      stdout: { write: (chunk: string) => void (stdout += chunk), isTTY: tty },
      stderr: { write: (chunk: string) => void (stderr += chunk), isTTY: tty },
    },
  };
  const instance = createCli(registry, options);
  return {
    options,
    run: (...argv: string[]) => instance.run(argv),
    stdout: () => stdout,
    stderr: () => stderr,
    surface: () => instance.surface(),
  };
}

function mcp() {
  const server = createMcpServer(registry, { context: () => ({ app: { jobs: ["build"] } }) });
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method, params });
    if (!response || !("result" in response)) throw new Error("expected a result");
    return response.result;
  };
  return { server, call };
}

function definitionError(ops: Operation<never>[]): string {
  try {
    createRegistry(ops, { name: "jobs", version: "1.0.0", callers: ["cli"] });
  } catch (error) {
    if (error instanceof OperationDefinitionError) return error.message;
    throw error;
  }
  throw new Error("expected a definition error");
}

describe("timeoutMs and longRunning", () => {
  it("stops an operation at the registry's default limit", async () => {
    const result = await registry.call("jobs.count", {}, ctx);
    expect(result.ok || result.failure).toMatchObject({
      code: "WHOCALLS_TIMEOUT",
      why: expect.stringContaining("within its 20 ms limit"),
    });
  });

  it("lets a long-running operation run past the default limit", async () => {
    const result = await registry.call("jobs.import", {}, ctx);
    expect(result).toMatchObject({ ok: true, output: { imported: 3 } });
  });

  it("still holds a long-running operation to its own timeoutMs", async () => {
    const capped = createRegistry([{ ...importJobs, timeoutMs: 10 }], {
      name: "jobs",
      version: "1.0.0",
      callers: [],
      timeoutMs: 1000,
    });
    const result = await capped.call("jobs.import", {}, ctx);
    expect(result.ok || result.failure.code).toBe("WHOCALLS_TIMEOUT");
  });

  it("tells MCP to wait for it, in the description the catalog gives", async () => {
    const { call } = mcp();
    const described = await call("tools/call", {
      name: "describe_operation",
      arguments: { name: "jobs.import" },
    });
    expect(described.structuredContent).toMatchObject({
      description:
        "Imports jobs from the upstream scheduler. It can take minutes: wait for its result instead of calling it again.",
    });
  });

  it("tells the CLI caller in its help, and at a terminal while it waits", async () => {
    const help = cli(true);
    await help.run("jobs", "import", "--help");
    expect(help.stdout()).toContain("Kind: write. It can take minutes.");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const terminal = cli(true);
      const slow = {
        ...importJobs,
        run: () =>
          new Promise<{ imported: number }>((done) =>
            setTimeout(() => done({ imported: 1 }), 3000),
          ),
      };
      const ran = createCli(
        createRegistry([slow], { name: "jobs", version: "1.0.0", callers: ["cli"] }),
        terminal.options,
      ).run(["jobs", "import", "--yes"]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await ran).toBe(0);
      expect(terminal.stderr()).toContain("jobs import can take minutes");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cli.format", () => {
  it("prints the formatted output, and --json still prints the Result", async () => {
    const text = cli();
    expect(await text.run("jobs", "list", "--format", "text")).toBe(0);
    expect(text.stdout()).toMatch(/\n- build\n- deploy\n$/);
    const json = cli();
    await json.run("jobs", "list", "--json");
    expect(JSON.parse(json.stdout())).toMatchObject({
      ok: true,
      output: { jobs: ["build", "deploy"] },
    });
  });
});

describe("cli.default", () => {
  it("runs the default command for its group", async () => {
    const run = cli();
    expect(await run.run("jobs", "--format", "text")).toBe(0);
    expect(run.stdout()).toMatch(/\n- build\n- deploy\n$/);
    expect(run.surface().map((entry) => entry.id)).toContain("jobs");
  });

  it("lists the group for --help, and marks the default", async () => {
    const run = cli(true);
    await run.run("jobs", "--help");
    expect(run.stdout()).toMatch(/jobs list +Lists the queued jobs\. \(default\)/);
    expect(run.stdout()).toMatch(/jobs add +Queues a job\.$/m);
    const help = cli(true);
    await help.run("jobs", "list", "--help");
    expect(help.stdout()).toContain("Usage: jobs jobs list [flags]\n       jobs jobs [flags]");
  });

  it("reads a word after the group as a mistyped command, not an argument", async () => {
    const run = cli();
    expect(await run.run("jobs", "lsit", "--json")).toBe(2);
    expect(JSON.parse(run.stdout()).failure).toMatchObject({
      code: "WHOCALLS_USAGE",
      why: "jobs lsit is not a command.",
    });
  });

  it("is one per group, on a command with a group, and the group is no other command", () => {
    const other = { ...addJob, cli: { default: true as const } };
    expect(definitionError([listJobs, other])).toBe(
      'jobs.add: cli.default: jobs.list is already the default of "jobs".',
    );
    const status = { ...listJobs, cli: { command: ["status"], default: true as const } };
    expect(definitionError([status])).toBe(
      'jobs.list: cli.default needs a command of two or more words; "status" has no group.',
    );
    const jobs = { ...addJob, cli: { command: ["jobs"] } };
    expect(definitionError([listJobs, jobs])).toBe(
      'jobs.list: cli.default makes "jobs" run it, and "jobs" is already the command of jobs.add.',
    );
  });
});

describe("a cli.format that throws", () => {
  it("fails without the error's text", async () => {
    const list = defineOperation()({
      name: "jobs.list",
      kind: "read",
      description: "Lists jobs.",
      input: toStandardJsonSchema(v.object({})),
      run: () => [],
      cli: {
        format: () => {
          throw new Error("token sk-123");
        },
      },
    });
    const jobs = createRegistry([list], { name: "jobs", version: "1.0.0", callers: ["cli"] });
    let printed = "";
    const stream = { write: (chunk: string) => void (printed += chunk), isTTY: false };
    const broken = createCli(jobs, {
      context: () => ({ app: undefined }),
      io: {
        env: {},
        stdin: Object.assign(new PassThrough(), { isTTY: false }).end(),
        stdout: stream,
        stderr: stream,
      },
    });
    expect(await broken.run(["jobs", "list", "--format", "text"])).toBe(1);
    expect(printed).toContain("WHOCALLS_HOST_FAILED");
    expect(printed).not.toContain("sk-123");
  });
});

describe("mcp.format", () => {
  it("replaces the text of a tool result and keeps the Result as structured content", async () => {
    const { call } = mcp();
    const result = await call("tools/call", { name: "list_jobs", arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: "1 jobs." }]);
    expect(result.structuredContent).toMatchObject({ output: { jobs: ["build"] } });
  });

  it("formats a catalog operation run through the catalog tools", async () => {
    const { call } = mcp();
    const result = await call("tools/call", {
      name: "run_write_operation",
      arguments: { name: "jobs.import", input: {} },
    });
    expect(result.content).toEqual([{ type: "text", text: "3 new jobs." }]);
  });

  it("leaves a failure's text alone", async () => {
    const { call } = mcp();
    const result = await call("tools/call", { name: "add_job", arguments: {} });
    expect(result.content).toEqual([
      { type: "text", text: expect.stringMatching(/^WHOCALLS_INVALID_INPUT: /) },
    ]);
  });
});

describe("openWorld", () => {
  it("serves openWorldHint only when the operation sets it", async () => {
    expect(toolHints(listJobs)).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(toolHints(importJobs)).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(toolHints(addJob)).not.toHaveProperty("openWorldHint");
    const { call } = mcp();
    const { tools } = (await call("tools/list")) as { tools: McpTool[] };
    expect(tools.find((tool) => tool.name === "list_jobs")?.annotations).toEqual({
      title: "List jobs",
      readOnlyHint: true,
      openWorldHint: false,
    });
  });

  it("is a hint the check compares, with MCP's default of true", () => {
    const tool = toolOf(listJobs)!;
    const { openWorldHint: _, ...annotations } = tool.annotations ?? {};
    const { problems } = checkInterfaces(
      createRegistry([listJobs], { name: "jobs", version: "1.0.0", callers: ["mcp"] }),
      { mcp: mcpSurface(registry, [{ ...tool, annotations }]) },
    );
    expect(problems).toEqual([
      expect.objectContaining({
        code: "MCP_HINT_MISMATCH",
        why: "list_jobs says openWorldHint: true, and jobs.list is a read operation that stays inside the app.",
        fix: "Serve openWorldHint: false.",
      }),
    ]);
  });
});

describe("toolOf", () => {
  it("builds the tool createMcpServer lists, so a hand-written server passes the check", async () => {
    const { call } = mcp();
    const { tools } = (await call("tools/list")) as { tools: McpTool[] };
    expect(tools.filter((tool) => ["list_jobs", "add_job"].includes(tool.name))).toEqual([
      toolOf(listJobs),
      toolOf(addJob),
    ]);
    expect(toolOf(importJobs)).toBeUndefined();
  });
});
