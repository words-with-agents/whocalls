import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import {
  createRegistry,
  defineOperation,
  formatMatrix,
  OperationError,
  type ApprovalRequest,
  type CallContext,
  type CallEvent,
  type OperationInput,
  type OperationName,
  type OperationOutput,
  type Result,
  type ResultOf,
  type RunContext,
  type Verdict,
} from "../src/index.ts";
import { createClient } from "../src/client.ts";
import { createCli } from "../src/cli.ts";
import { createHttpHandler } from "../src/http.ts";
import { createMcpServer } from "../src/mcp.ts";
import { createRemoteRegistry, fetchManifest } from "../src/remote.ts";
import { fakeIo } from "./fake-io.ts";
import { createApp, type App, type Flag } from "./example/app.ts";
import { grantKey, operations, registry } from "./example/registry.ts";

const operator = (extra: Partial<CallContext<App>> = {}): CallContext<App> => ({
  caller: "cli",
  app: createApp("operator"),
  user: { id: "u1", name: "Ada" },
  ...extra,
});

function failure(result: Result) {
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result)}`);
  return result;
}

function success(result: Result) {
  if (!result.ok) throw new Error(`expected a success, got ${JSON.stringify(result.failure)}`);
  return result;
}

// Many cases send input the types refuse, to see the pipeline's validation answer.
const call = (name: string, input: unknown, ctx: CallContext<App>) =>
  registry.call(name, input, ctx);

const staging = { environment: "staging", flag: "checkout", state: "off" } as const;
const production = { environment: "production", flag: "checkout", state: "off" } as const;

describe("registry.call, in pipeline order", () => {
  it("1. finds the operation, and lists the closest names", async () => {
    const result = failure(await call("flags.sett", staging, operator()));
    expect(result).toMatchObject({ operation: "flags.sett", changed: "no" });
    expect(result.failure.code).toBe("WHOCALLS_UNKNOWN_OPERATION");
    expect(result.failure.fix).toMatch(/^Use one of: flags\.set, /);
  });

  it("1. lets the host explain an unknown name, and keeps the closest names for the rest", async () => {
    const explaining = createRegistry(operations, {
      ...registry.options,
      unknown: (name) =>
        name.startsWith("queue.") ? { why: "Queues are off in this app." } : undefined,
    });
    const off = failure(await explaining.call("queue.list" as string, {}, operator()));
    expect(off.failure).toEqual({
      code: "WHOCALLS_UNKNOWN_OPERATION",
      why: "Queues are off in this app.",
    });
    const typo = failure(await explaining.call("flags.sett" as string, staging, operator()));
    expect(typo.failure.fix).toMatch(/^Use one of: flags\.set, /);
  });

  it("1. suggests the operation meant when the typo is longer than every name", async () => {
    const typo = `flags.set${"-please".repeat(4)}`;
    expect(typo.length).toBeGreaterThan(Math.max(...operations.map((op) => op.name.length)));
    const result = failure(await call(typo, staging, operator()));
    expect(result.failure.fix).toMatch(/^Use one of: flags\.set, /);
  });

  // Comparing the whole name takes far longer than the runner's time limit for a test.
  it("1. answers a very long unknown name without comparing all of it", async () => {
    const names = Array.from({ length: 1000 }, (_, i) => `group.action${i}`);
    const large = createRegistry(
      names.map((name) => ({ ...operations[0], name, mcp: { catalog: true as const } })),
      { name: "large", version: "1.0.0", callers: ["http"] },
    );
    const ctx = operator({ caller: "http" });
    const { failure: refused } = failure(await large.call("x".repeat(200_000), {}, ctx));
    expect(refused.code).toBe("WHOCALLS_UNKNOWN_OPERATION");
    const suggested = /^Use one of: (.+)\.$/.exec(refused.fix ?? "")?.[1]?.split(", ");
    expect(suggested).toHaveLength(3);
    expect(names).toEqual(expect.arrayContaining(suggested ?? []));
  });

  it("2. refuses an operation excluded for the caller, with the reason", async () => {
    const result = failure(await call("cache.clear", {}, operator({ caller: "mcp" })));
    expect(result.failure).toEqual({
      code: "WHOCALLS_EXCLUDED",
      why: "Clearing the cache slows every service for a minute; an operator runs `flags cache clear` from the CLI.",
    });
    expect(failure(await call("keys.rotate", {}, operator({ caller: "ui" }))).failure.code).toBe(
      "WHOCALLS_EXCLUDED",
    );
  });

  it("2. refuses a via operation called by name over MCP", async () => {
    const result = failure(await call("notices.post", { text: "hi" }, operator({ caller: "mcp" })));
    expect(result.failure.code).toBe("WHOCALLS_EXCLUDED");
    expect(result.failure.why).toMatch(/runs inside flags\.set/);
  });

  it("2 before 3: an excluded call is refused before its input is read", async () => {
    const result = failure(
      await call("cache.clear", { dryRun: "yes" }, operator({ caller: "mcp" })),
    );
    expect(result.failure.code).toBe("WHOCALLS_EXCLUDED");
  });

  it("3. validates the input and reports every issue with its path", async () => {
    const result = failure(await call("flags.set", { environment: "dev", flag: "" }, operator()));
    expect(result.failure.code).toBe("WHOCALLS_INVALID_INPUT");
    expect(result.failure.issues?.map((issue) => issue.path)).toEqual([
      "environment",
      "flag",
      "state",
    ]);
    expect(result.failure.why).toMatch(/^flags\.set rejected its input: environment: /);
  });

  describe("3. with a list of wrong rows", () => {
    const importing = createRegistry(
      [
        defineOperation<App>()({
          name: "flags.import",
          kind: "destructive",
          description: "Replaces the flags with these rows.",
          input: toStandardJsonSchema(
            v.object({
              rows: v.optional(v.array(v.string())),
              groups: v.optional(v.record(v.string(), v.array(v.string()))),
            }),
          ),
          run: () => null,
          report: () => "Imported.",
          mcp: { tool: "import_flags", title: "Import flags" },
        }),
      ],
      { name: "importer", version: "1.0.0", callers: ["cli", "mcp", "http"] },
    );
    const rows = (count: number) => ({ rows: Array.from({ length: count }, () => 1) });
    const app = createApp("operator");
    const message = "Invalid type: Expected string but received 1";
    const listed = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ path: `rows.${i}`, message }));
    const named = listed(100)
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    const first100 = {
      code: "WHOCALLS_INVALID_INPUT",
      why: `flags.import rejected its input: 5000 issues, of which these are the first 100: ${named}.`,
      fix: "Correct each field in `issues` and call again.",
      issues: listed(100),
    };

    it("reports all of 100 issues, without a total", async () => {
      const result = failure(
        await importing.call("flags.import" as string, rows(100), operator({ app })),
      );
      expect(result.failure).toEqual({
        ...first100,
        why: `flags.import rejected its input: ${named}.`,
      });
    });

    it("says how many there are from 101 on", async () => {
      const result = failure(
        await importing.call("flags.import" as string, rows(101), operator({ app })),
      );
      expect(result.failure.issues).toEqual(listed(100));
      expect(result.failure.why).toMatch(
        /: 101 issues, of which these are the first 100: rows\.0: /,
      );
    });

    it("gives HTTP, the client and a remote registry the first 100 and the total", async () => {
      const handler = createHttpHandler(importing, { context: () => ({ app }) });
      const base = "https://flags.example/operations";
      const fetch = (input: string | URL | Request, init?: RequestInit) =>
        handler.fetch(new Request(input, init));
      const response = await fetch(`${base}/flags.import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rows(5000)),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, failure: first100 });

      const client = createClient<typeof importing>({ baseUrl: base, fetch });
      // @ts-expect-error The rows are numbers on purpose.
      expect(failure(await client.flags.import(rows(5000))).failure).toEqual(first100);

      const remote = createRemoteRegistry({
        baseUrl: base,
        manifest: await fetchManifest({ baseUrl: base, fetch }),
        callers: ["cli"],
        fetch,
      });
      const forwarded = await remote.call("flags.import" as string, rows(5000), {
        caller: "cli",
        app: undefined,
      });
      expect(failure(forwarded).failure).toEqual(first100);
    });

    it("gives MCP the first 100 and the total, in the text and the structured content", async () => {
      const server = createMcpServer(importing, { context: () => ({ app }) });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "import_flags", arguments: rows(5000) },
      });
      expect(response).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              text: `WHOCALLS_INVALID_INPUT: ${first100.why}\nfix: ${first100.fix}\nchanged: no`,
            },
          ],
          structuredContent: { failure: first100 },
        },
      });
    });

    it.each([false, true])("tells the CLI the total, terminal: %s", async (tty) => {
      const { io, stdout, stderr } = fakeIo({ tty, stdin: JSON.stringify(rows(5000)) });
      const cli = createCli(importing, { context: () => ({ app }), io });
      expect(await cli.run(["flags", "import", "--input", "-"])).toBe(2);
      expect(stdout() + stderr()).toContain(
        "5000 issues, of which these are the first 100: rows.0",
      );
      expect(stdout() + stderr()).not.toContain("rows.100:");
    });

    it("cuts a path the sender made very long, and keeps one of 1,000 characters", async () => {
      const pathFor = async (key: string) => {
        const input = { groups: { [key]: [1] } };
        const result = failure(
          await importing.call("flags.import" as string, input, operator({ app })),
        );
        expect(result.failure.why).toContain(`: ${result.failure.issues?.[0]?.path}: `);
        return result.failure.issues?.[0]?.path;
      };
      const fits = "k".repeat(1000 - "groups..0".length);
      expect(await pathFor(fits)).toBe(`groups.${fits}.0`);
      expect(await pathFor("k".repeat(50_000))).toBe(`groups.${"k".repeat(993)}…`);
    });
  });

  it("3 before 4: invalid input is reported before read-only", async () => {
    const result = failure(await call("flags.set", {}, operator({ readOnly: true })));
    expect(result.failure.code).toBe("WHOCALLS_INVALID_INPUT");
  });

  it("4. refuses a write in read-only mode, and runs reads and readOnlyWhen calls", async () => {
    const ctx = operator({ readOnly: true });
    expect(failure(await call("flags.set", staging, ctx)).failure.code).toBe("WHOCALLS_READ_ONLY");
    expect(failure(await call("cache.clear", {}, ctx)).failure.code).toBe("WHOCALLS_READ_ONLY");
    expect(success(await call("flags.find", {}, ctx)).changed).toBe("no");
    expect(success(await call("cache.clear", { dryRun: true }, ctx))).toMatchObject({
      changed: "no",
      message: "The cache would be cleared.",
    });
    expect(ctx.app.store.cacheClears).toBe(0);
  });

  it("4 before 5: read-only is reported before allow", async () => {
    const result = failure(
      await call("flags.set", staging, operator({ readOnly: true, app: createApp("viewer") })),
    );
    expect(result.failure.code).toBe("WHOCALLS_READ_ONLY");
  });

  it("5. runs the registry's allow, with needs", async () => {
    const result = failure(
      await call("flags.set", staging, operator({ app: createApp("viewer") })),
    );
    expect(result.failure).toMatchObject({
      code: "WHOCALLS_NOT_ALLOWED",
      why: "Ada may not run flags.set.",
      needs: "the operator role",
    });
  });

  it("5. runs the operation's allow after the registry's", async () => {
    const agent = { id: "a1", kind: "agent" as const };
    const ctx = operator({ actor: agent, confirmedByPerson: true });
    expect(failure(await call("keys.rotate", {}, ctx)).failure.needs).toBe(
      "a person, not an agent",
    );
    const viewer = operator({ actor: agent, app: createApp("viewer") });
    expect(failure(await call("keys.rotate", {}, viewer)).failure.needs).toBe("the operator role");
  });

  it("5 before 6: a call that allow refuses never asks for approval", async () => {
    const check = vi.fn(() => false);
    const strict = createRegistry(operations, { ...registry.options, approval: { check } });
    const result = failure(
      await strict.call("flags.set", production, operator({ app: createApp("viewer") })),
    );
    expect(result.failure.code).toBe("WHOCALLS_NOT_ALLOWED");
    expect(check).not.toHaveBeenCalled();
  });

  it("6. requires approval when the predicate says so, with the approval URL", async () => {
    const ctx = operator();
    const result = failure(await call("flags.set", production, ctx));
    expect(result.changed).toBe("no");
    expect(result.failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
    expect(result.failure.approvalUrl).toMatch(
      /^https:\/\/flags\.example\/approve\?operation=flags\.set&input=[0-9a-f]{64}$/,
    );
    expect(result.failure.fix).toContain(result.failure.approvalUrl);
    expect(ctx.app.store.flags[1]?.state).toBe("on");
    expect(success(await call("flags.set", staging, ctx)).changed).toBe("yes");
  });

  it("6. runs once with a grant bound to the operation, input hash and actor, and consumes it", async () => {
    const ctx = operator({ actor: { id: "agent-1", kind: "agent" } });
    const hash = new URL(
      failure(await call("flags.set", production, ctx)).failure.approvalUrl!,
    ).searchParams.get("input")!;
    ctx.app.grants.add(grantKey("flags.set", hash, "agent-2"));
    expect(failure(await call("flags.set", production, ctx)).failure.code).toBe(
      "WHOCALLS_APPROVAL_REQUIRED",
    );
    ctx.app.grants.add(grantKey("flags.set", hash, "agent-1"));
    expect(success(await call("flags.set", production, ctx)).changed).toBe("yes");
    expect(ctx.app.grants.size).toBe(1);
    const again = { ...production, state: "on" };
    expect(failure(await call("flags.set", again, ctx)).failure.code).toBe(
      "WHOCALLS_APPROVAL_REQUIRED",
    );
  });

  it("6. hashes the operation name and the validated input with sorted keys", async () => {
    const requests: ApprovalRequest[] = [];
    const recording = createRegistry(operations, {
      ...registry.options,
      approval: { check: (request) => (requests.push(request), false) },
    });
    await recording.call("flags.set", production, operator());
    await recording.call(
      "flags.set",
      { state: "off", flag: "checkout", environment: "production" },
      operator(),
    );
    const expected = createHash("sha256")
      .update('flags.set\n{"environment":"production","flag":"checkout","state":"off"}')
      .digest("hex");
    expect(requests.map((request) => request.inputHash)).toEqual([expected, expected]);
    expect(requests[0]).toMatchObject({ operation: "flags.set", input: production });
  });

  it("6. skips approval when a person confirmed, and requires it for approval: person", async () => {
    expect(
      success(await call("flags.set", production, operator({ confirmedByPerson: true }))).changed,
    ).toBe("yes");
    expect(failure(await call("keys.rotate", {}, operator())).failure.code).toBe(
      "WHOCALLS_APPROVAL_REQUIRED",
    );
    expect(
      success(await call("keys.rotate", {}, operator({ confirmedByPerson: true }))).output,
    ).toEqual({
      version: 2,
    });
  });

  it("6. refuses with the host's own code when approval.check returns a failure", async () => {
    const refusal = {
      code: "CONFIRMATION_REQUIRED",
      why: "Nobody confirmed this change.",
      fix: "Ask the user to confirm it.",
      status: 409,
    };
    const requests: ApprovalRequest<App>[] = [];
    const url = vi.fn(() => "https://flags.example/approve");
    const gated = createRegistry(operations, {
      ...registry.options,
      approval: {
        check: (request) => {
          requests.push(request);
          return request.ctx.app.grants.delete(request.operation) || refusal;
        },
        url,
      },
    });
    const ctx = operator({ caller: "mcp" });
    // A field the model adds never approves: the check gets the validated input, without it.
    const smuggled = { ...production, confirm: true, approved: true, confirmedByPerson: true };
    const refused = failure(await gated.call("flags.set" as string, smuggled, ctx));
    expect(refused).toMatchObject({ changed: "no", failure: refusal });
    expect(refused.failure).toEqual(refusal);
    expect(requests.map((request) => request.input)).toEqual([production]);
    expect(url).not.toHaveBeenCalled();
    expect(ctx.app.store.flags[1]?.state).toBe("on");
    ctx.app.grants.add("flags.set");
    expect(success(await gated.call("flags.set", production, ctx)).changed).toBe("yes");
  });

  it("9. turns report into the message", async () => {
    const result = success(await call("flags.set", staging, operator()));
    expect(result).toMatchObject({
      ok: true,
      operation: "flags.set",
      changed: "yes",
      output: { environment: "staging", flag: "checkout", state: "off" },
      message: "checkout is now off in staging.",
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("9. keeps the message of unchanged() and reports changed: no", async () => {
    const result = success(await call("flags.set", { ...staging, state: "on" }, operator()));
    expect(result).toMatchObject({
      changed: "no",
      output: { flag: "checkout", state: "on" },
      message: "checkout was already on.",
    });
  });

  it("9. a report that throws fails, and says the write may have changed something", async () => {
    const operation = defineOperation<App>();
    const add = operation({
      name: "notes.add",
      kind: "write",
      description: "Adds a note to the flag log.",
      input: toStandardJsonSchema(v.object({})),
      run: (_input, ctx) => {
        ctx.app.store.notices.push("added");
        return { added: true };
      },
      report: () => {
        throw new Error("no template");
      },
    });
    const events: CallEvent[] = [];
    const notes = createRegistry([add], {
      name: "notes",
      version: "1.0.0",
      callers: ["cli"],
      onCall: (event) => void events.push(event),
    });
    const ctx = operator();
    const result = failure(await notes.call("notes.add", {}, ctx));
    expect(result).toMatchObject({
      changed: "unknown",
      failure: {
        code: "WHOCALLS_FAILED",
        why: "notes.add ran, and its report failed unexpectedly.",
      },
    });
    expect(events.map((event) => event.error)).toEqual([new Error("no template")]);
    expect(ctx.app.store.notices).toEqual(["added"]);
  });

  it("returns a read without a message", async () => {
    const result = success(await call("flags.find", { query: "dark" }, operator()));
    expect(result.message).toBeUndefined();
    expect(result.output).toEqual({
      flags: [{ environment: "production", flag: "dark-mode", state: "off" }],
    });
  });

  it("adds docs from options.docs", async () => {
    const documented = createRegistry(operations, {
      ...registry.options,
      docs: (code) => `https://flags.example/errors/${code}`,
    });
    const result = failure(await documented.call("flags.nope" as string, {}, operator()));
    expect(result.failure.docs).toBe("https://flags.example/errors/WHOCALLS_UNKNOWN_OPERATION");
  });
});

describe("running handlers", () => {
  const operation = defineOperation();
  const input = toStandardJsonSchema(v.object({}));

  function single(
    kind: "read" | "write",
    run: Parameters<typeof operation>[0]["run"],
    timeoutMs?: number,
  ) {
    return createRegistry(
      [
        operation({
          name: "job.run",
          kind,
          description: "Runs the job.",
          input,
          run,
          timeoutMs,
          report: () => "Ran.",
        }),
      ],
      { name: "jobs", version: "1.0.0", callers: ["cli"] },
    );
  }
  const ctx = { caller: "cli", app: undefined };

  /** A write behind an async `allow` and a single-use approval, each of which can cancel the call. */
  function gated(cancelDuring?: "allow" | "hash" | "approval" | "refusal") {
    const controller = new AbortController();
    const run = vi.fn(async () => null);
    const onCall = vi.fn<(event: CallEvent) => void>();
    const check = vi.fn(async () => {
      await Promise.resolve();
      if (cancelDuring === "approval" || cancelDuring === "refusal") controller.abort();
      return cancelDuring !== "refusal";
    });
    const operation = defineOperation<null>()({
      name: "job.run",
      kind: "write",
      summary: "Run.",
      description: "Runs.",
      input: toStandardJsonSchema(v.object({})),
      report: () => "Ran.",
      approval: () => {
        if (cancelDuring === "hash") queueMicrotask(() => controller.abort());
        return true;
      },
      run,
    });
    const job = createRegistry([operation], {
      name: "jobs",
      version: "1.0.0",
      callers: ["cli"],
      allow: async (): Promise<true> => {
        await Promise.resolve();
        if (cancelDuring === "allow") controller.abort();
        return true;
      },
      approval: { check },
      onCall,
    });
    const start = () =>
      job.call("job.run", {}, { caller: "cli", app: null, signal: controller.signal });
    return { start, run, check, onCall };
  }

  it.each([
    ["allow", 0],
    ["hash", 0],
    ["approval", 1],
    ["refusal", 1],
  ] as const)("7. never runs a write cancelled during %s", async (step, checks) => {
    const { start, run, check, onCall } = gated(step);
    const result = failure(await start());
    expect(result).toMatchObject({ changed: "no", failure: { code: "WHOCALLS_CANCELLED" } });
    expect(run).not.toHaveBeenCalled();
    // Cancelled before `approval.check`, the call leaves a single-use approval for the next one.
    expect(check).toHaveBeenCalledTimes(checks);
    expect(onCall).toHaveBeenCalledOnce();
    expect(onCall.mock.calls[0]![0].result).toEqual(result);
  });

  it("7. runs a call whose signal nobody aborted", async () => {
    const { start, run } = gated();
    expect(success(await start()).changed).toBe("yes");
    expect(run).toHaveBeenCalledOnce();
  });

  it("7. lets a cancelled handler clean up through ctx.call", async () => {
    const controller = new AbortController();
    const release = vi.fn(async () => null);
    const base = {
      kind: "write",
      summary: "Run.",
      description: "Runs.",
      input: toStandardJsonSchema(v.object({})),
      report: () => "Ran.",
    } as const;
    const unlock = defineOperation<null>()({ ...base, name: "lock.release", run: release });
    const deploy = defineOperation<null>()({
      ...base,
      name: "deploy.run",
      run: async (_input, runCtx) => {
        try {
          controller.abort();
          runCtx.signal.throwIfAborted();
        } finally {
          await runCtx.call(unlock, {});
        }
      },
    });
    const jobs = createRegistry([unlock, deploy], {
      name: "jobs",
      version: "1.0.0",
      callers: ["cli"],
    });
    await jobs.call("deploy.run", {}, { caller: "cli", app: null, signal: controller.signal });
    expect(release).toHaveBeenCalledOnce();
  });

  it("8. times out, aborts the signal and says the limit and the elapsed time", async () => {
    let signal: AbortSignal | undefined;
    const slow = single(
      "write",
      (_input, runCtx) => {
        signal = runCtx.signal;
        return new Promise(() => {});
      },
      20,
    );
    const result = failure(await slow.call("job.run", {}, ctx));
    expect(result.changed).toBe("unknown");
    expect(result.failure.code).toBe("WHOCALLS_TIMEOUT");
    expect(result.failure.why).toMatch(/within its 20 ms limit and was stopped after \d+ ms/);
    expect(signal?.aborted).toBe(true);
  });

  it("8. a read that times out changed nothing", async () => {
    const result = failure(
      await single("read", () => new Promise(() => {}), 10).call("job.run", {}, ctx),
    );
    expect(result).toMatchObject({ changed: "no", failure: { code: "WHOCALLS_TIMEOUT" } });
  });

  /** A registry of reads named by key, so a test can write how one handler calls another. */
  function reads(
    handlers: Record<string, (runCtx: RunContext) => unknown>,
    allow?: (signal: AbortSignal | undefined, name: string) => Promise<true>,
  ) {
    return createRegistry(
      Object.entries(handlers).map(([name, handler]) =>
        defineOperation()({
          name,
          kind: "read",
          summary: "Run.",
          description: "Runs.",
          input: toStandardJsonSchema(v.object({})),
          allow: allow && ((context) => allow(context.signal, name)),
          run: async (_input, runCtx) => handler(runCtx),
        }),
      ),
      { name: "jobs", version: "1.0.0", callers: ["cli"] },
    );
  }

  it("8. cancels calls started through another context during abort dispatch", async () => {
    const controller = new AbortController();
    let launch!: () => void;
    let pending!: Promise<unknown>;
    const jobs = reads({
      "outer.run": async (outer) => {
        outer.signal.addEventListener("abort", () => launch());
        await outer.call("inner.run", {});
      },
      "inner.run": (inner) => {
        launch = () => {
          pending = inner.call("inner.look", {});
        };
        controller.abort("stopped");
      },
      "inner.look": ({ signal }) => signal.reason,
    });
    await jobs.call("outer.run", {}, { ...ctx, signal: controller.signal });
    expect(await pending).toBe("stopped");
  });

  it("8. passes the caller's abort on with its reason, to nested calls made before and after it", async () => {
    const controller = new AbortController();
    const reasons: unknown[] = [];
    let start = () => {};
    const started = new Promise<void>((resolve) => (start = resolve));
    const jobs = reads({
      "outer.run": async (runCtx) => {
        const before = runCtx.call("inner.wait", {});
        await started;
        controller.abort("stopped");
        await before;
        await runCtx.call("inner.look", {});
        reasons.push(runCtx.signal.reason);
      },
      "inner.wait": ({ signal }) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            reasons.push(signal.reason);
            resolve();
          });
          start();
        }),
      "inner.look": ({ signal }) => reasons.push(signal.reason),
    });
    await jobs.call("outer.run", {}, { ...ctx, signal: controller.signal });
    expect(reasons).toEqual(["stopped", "stopped", "stopped"]);
  });

  it.each(["returns", "throws"])(
    "8. lets go of a call once its handler %s, with a listener left on its signal",
    async (end) => {
      const controller = new AbortController();
      const left = vi.fn();
      const job = single("read", (_input, runCtx) => {
        runCtx.signal.addEventListener("abort", left);
        if (end === "throws") throw new Error("disk full");
        return null;
      });
      await job.call("job.run", {}, { ...ctx, signal: controller.signal });
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
      controller.abort();
      // Reaching the listener would mean that the caller's signal still holds it, and all it closes over.
      expect(left).not.toHaveBeenCalled();
    },
  );

  it("8. lets go of a nested call while the handler that made it runs on", async () => {
    const controller = new AbortController();
    const left = vi.fn();
    const own = vi.fn();
    const jobs = reads({
      "outer.run": async (runCtx) => {
        runCtx.signal.addEventListener("abort", own);
        await runCtx.call("inner.run", {});
        controller.abort();
      },
      "inner.run": ({ signal }) => signal.addEventListener("abort", left),
    });
    await jobs.call("outer.run", {}, { ...ctx, signal: controller.signal });
    expect(own).toHaveBeenCalledOnce();
    expect(left).not.toHaveBeenCalled();
  });

  it("8. still aborts nested calls that a finished handler left running or makes later", async () => {
    const controller = new AbortController();
    const aborted: string[] = [];
    let started = 0;
    let middle!: AbortSignal;
    let callLater = () => {};
    const wait =
      (name: string) =>
      ({ signal }: RunContext) =>
        new Promise<void>((resolve) => {
          started++;
          signal.addEventListener("abort", () => {
            aborted.push(name);
            resolve();
          });
        });
    const jobs = reads({
      "outer.run": (runCtx) => runCtx.call("middle.run", {}),
      "middle.run": async (runCtx) => {
        middle = runCtx.signal;
        callLater = () => void runCtx.call("inner.later", {});
        void runCtx.call("inner.running", {});
        await vi.waitFor(() => expect(started).toBe(1));
      },
      "inner.running": wait("running"),
      "inner.later": wait("later"),
    });
    await jobs.call("outer.run", {}, { ...ctx, signal: controller.signal });
    expect(getEventListeners(middle, "abort")).toEqual([]);
    callLater();
    await vi.waitFor(() => expect(started).toBe(2));
    controller.abort();
    expect(aborted).toEqual(["running", "later"]);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  });

  it("8. follows real cancellation even when another listener stops propagation", async () => {
    const host = new AbortController();
    host.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const jobs = reads({
      "job.run": ({ signal }) => {
        host.abort("shutdown");
        return signal.reason;
      },
    });
    expect(await jobs.call("job.run", {}, { ...ctx, signal: host.signal })).toMatchObject({
      output: "shutdown",
    });
  });

  it("8. passes a timeout to nested calls even when the handler stops propagation", async () => {
    let child!: AbortSignal;
    const jobs = reads({
      "outer.run": (runCtx) => {
        runCtx.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
        return runCtx.call("inner.wait", {});
      },
      "inner.wait": ({ signal }) => {
        child = signal;
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      },
    });
    await jobs.call("outer.run", {}, { ...ctx, timeoutMs: 20 });
    expect(child.reason).toMatchObject({ name: "TimeoutError" });
  });

  it("8. keeps a pending nested permission check cancellable after the parent returns", async () => {
    const host = new AbortController();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let permission: AbortSignal | undefined;
    let pending!: Promise<unknown>;
    const jobs = reads(
      {
        "outer.run": async (runCtx) => {
          pending = runCtx.call("inner.run", {});
          await started.promise;
        },
        "inner.run": ({ signal }) => signal.reason,
      },
      async (signal, name) => {
        if (name === "inner.run") {
          permission = signal;
          started.resolve();
          await resume.promise;
        }
        return true as const;
      },
    );
    await jobs.call("outer.run", {}, { ...ctx, signal: host.signal });
    host.abort("shutdown");
    resume.resolve();
    expect(await pending).toBe("shutdown");
    expect(permission?.reason).toBe("shutdown");
  });

  it("8. ignores synthetic abort events and still follows the caller", async () => {
    const host = new AbortController();
    const jobs = reads({
      "job.run": ({ signal }) => {
        host.signal.dispatchEvent(new Event("abort"));
        const early = signal.aborted;
        host.abort("shutdown");
        return [early, signal.reason];
      },
    });
    expect(await jobs.call("job.run", {}, { ...ctx, signal: host.signal })).toMatchObject({
      output: [false, "shutdown"],
    });
  });

  it("8. only ctx.call inherits cancellation after its parent finishes", async () => {
    const host = new AbortController();
    let finished!: AbortSignal;
    const jobs = reads({
      "outer.run": ({ signal }) => {
        finished = signal;
      },
      "other.run": ({ signal }) => {
        host.abort();
        return signal.aborted;
      },
    });
    await jobs.call("outer.run", {}, { ...ctx, signal: host.signal });
    expect(await jobs.call("other.run", {}, { ...ctx, signal: finished })).toMatchObject({
      output: false,
    });
  });

  it("8. aborts calls nested thousands deep without overflowing the stack", async () => {
    const controller = new AbortController();
    let depth = 0;
    let stopped = 0;
    const jobs = reads({
      "job.run": async (runCtx) => {
        if (++depth < 3000) await runCtx.call("job.run", {});
        else controller.abort();
        if (runCtx.signal.aborted) stopped++;
      },
    });
    await jobs.call("job.run", {}, { ...ctx, signal: controller.signal });
    expect(stopped).toBe(3000);
  });

  it("8. a write that throws reports changed: unknown", async () => {
    const result = failure(
      await single("write", () => {
        throw new Error("disk full at sk-123");
      }).call("job.run", {}, ctx),
    );
    expect(result).toMatchObject({
      changed: "unknown",
      failure: { code: "WHOCALLS_FAILED", why: "job.run failed unexpectedly." },
    });
  });

  it("8. a read that throws reports changed: no", async () => {
    const result = failure(
      await single("read", () => {
        throw new Error("offline");
      }).call("job.run", {}, ctx),
    );
    expect(result).toMatchObject({ changed: "no", failure: { code: "WHOCALLS_FAILED" } });
  });

  it("8. an OperationError gives its own code, why and fix", async () => {
    const thrown = (changed?: "no") => () => {
      throw new OperationError({
        code: "JOB_LOCKED",
        why: "Another job holds the lock.",
        fix: "Wait.",
        changed,
      });
    };
    expect(failure(await single("write", thrown()).call("job.run", {}, ctx))).toMatchObject({
      changed: "unknown",
      failure: { code: "JOB_LOCKED", why: "Another job holds the lock.", fix: "Wait." },
    });
    expect(failure(await single("write", thrown("no")).call("job.run", {}, ctx)).changed).toBe(
      "no",
    );
    const notFound = failure(await call("flags.set", { ...staging, flag: "nope" }, operator()));
    expect(notFound).toMatchObject({
      changed: "no",
      failure: { code: "FLAG_NOT_FOUND", status: 404 },
    });
  });

  it("takes an HTTP error status on an OperationError, and nothing else", () => {
    expect(new OperationError({ code: "GONE", why: "It is gone.", status: 410 }).failure).toEqual({
      code: "GONE",
      why: "It is gone.",
      status: 410,
    });
    for (const status of [200, 302, 600, 404.5]) {
      expect(() => new OperationError({ code: "GONE", why: "It is gone.", status })).toThrow(
        `OperationError status ${status} is not an HTTP error status, 400 to 599.`,
      );
    }
  });
});

describe("an allow that hangs", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const ctx = { caller: "http", app: null };
  const hang = () => new Promise<never>(() => {});
  const after = (ms: number, verdict: Verdict = true) =>
    new Promise<Verdict>((resolve) => setTimeout(() => resolve(verdict), ms));

  /** A write named `job.run` whose `allow` the test writes, beside a read anyone may use. */
  function jobs(
    allow: () => Verdict | Promise<Verdict>,
    limits: { operation?: number; registry?: number; longRunning?: true } = { registry: 1000 },
    run: (ctx: RunContext<null>) => unknown = () => null,
  ) {
    const operation = defineOperation<null>();
    const shared = {
      summary: "Run.",
      description: "Runs.",
      input: toStandardJsonSchema(v.object({})),
      mcp: { catalog: true },
    } as const;
    const handler = vi.fn(async (_input: unknown, runCtx: RunContext<null>) => run(runCtx));
    const job = operation({
      ...shared,
      name: "job.run",
      kind: "write",
      allow,
      timeoutMs: limits.operation,
      longRunning: limits.longRunning,
      report: () => "Ran.",
      run: handler,
    });
    const look = operation({ ...shared, name: "job.look", kind: "read", run: () => null });
    const registry = createRegistry([job, look], {
      name: "jobs",
      version: "1.0.0",
      callers: ["http", "mcp"],
      timeoutMs: limits.registry,
    });
    return { registry, handler };
  }
  /** The same jobs, with an unlimited `outer.run` whose handler calls `job.run`. */
  function calling(
    { operations, options }: ReturnType<typeof jobs>["registry"],
    first?: () => void,
  ) {
    const outer = defineOperation<null>()({
      name: "outer.run",
      kind: "read",
      description: "Runs.",
      input: toStandardJsonSchema(v.object({})),
      longRunning: true,
      run: async (_input, runCtx) => {
        first?.();
        return runCtx.call("job.run", {});
      },
    });
    return createRegistry([...operations, outer], { ...options, callers: ["http"] });
  }
  const timedOut = { changed: "no", failure: { code: "WHOCALLS_TIMEOUT" } };

  it.each([
    ["the registry's limit", { registry: 1000 }, {}, 1000],
    ["the operation's own limit", { operation: 200, registry: 1000 }, {}, 200],
    ["the call's limit", { operation: 200, registry: 1000 }, { timeoutMs: 50 }, 50],
    ["the registry's limit when long-running", { registry: 1000, longRunning: true }, {}, 1000],
  ] as const)("ends the call at %s", async (_, limits, extra, limit) => {
    const { registry, handler } = jobs(hang, limits);
    const settled = vi.fn();
    const result = registry.call("job.run", {}, { ...ctx, ...extra });
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    expect(await result).toMatchObject(timedOut);
    expect(failure(await result).failure.why).toContain(`within its ${limit} ms limit`);
    expect(handler).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["answers", () => after(1500)],
    ["rejects", () => after(1500).then(() => Promise.reject(new Error("late")))],
  ])("never runs the handler when allow %s after the limit", async (_, allow) => {
    // Vitest fails the run on an unhandled rejection, so the second case also covers that.
    const { registry, handler } = jobs(allow);
    const result = registry.call("job.run", {}, ctx);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toMatchObject(timedOut);
    expect(handler).not.toHaveBeenCalled();
  });

  it("gives the handler its whole limit after a slow allow", async () => {
    const { registry } = jobs(
      () => after(900),
      { registry: 1000 },
      () => after(900),
    );
    const result = registry.call("job.run", {}, ctx);
    await vi.advanceTimersByTimeAsync(1800);
    expect(await result).toMatchObject({ ok: true, durationMs: 1800 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts one timer, the handler's, when allow answers synchronously", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const { registry, handler } = jobs(() => true);
    expect(await registry.call("job.run", {}, ctx)).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledOnce();
    expect(timer).toHaveBeenCalledOnce();
  });

  it("awaits a registry allow that is a thenable but no Promise, before the operation's", async () => {
    const own = vi.fn(() => true as const);
    const { registry, handler } = jobs(own);
    const host = createRegistry(registry.operations, {
      ...registry.options,
      // SAFETY: a query builder is typed as a Promise and has only `then`.
      allow: () =>
        ({
          // oxlint-disable-next-line unicorn/no-thenable
          then: (done: (verdict: Verdict) => void) => done({ needs: "a role" }),
        }) as unknown as Promise<Verdict>,
    });
    expect(await host.call("job.run", {}, ctx)).toMatchObject({
      failure: { code: "WHOCALLS_NOT_ALLOWED", needs: "a role" },
    });
    expect(own).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("waits for a slow allow when no limit is set", async () => {
    const { registry } = jobs(() => after(60_000), {});
    const result = registry.call("job.run", {}, ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toMatchObject({ ok: true });
  });

  it.each([{ registry: 1000 }, {}])("ends a cancelled call at once, with %o", async (limits) => {
    const { registry, handler } = jobs(hang, limits);
    const host = new AbortController();
    const result = registry.call("job.run", {}, { ...ctx, signal: host.signal });
    await vi.advanceTimersByTimeAsync(50);
    host.abort();
    expect(await result).toMatchObject({
      changed: "no",
      failure: { code: "WHOCALLS_CANCELLED" },
      durationMs: 50,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(host.signal, "abort")).toEqual([]);
  });

  it("still throws what allow throws in time", async () => {
    const { registry } = jobs(() => Promise.reject(new Error("no database")));
    await expect(registry.call("job.run", {}, ctx)).rejects.toThrow("no database");
    await expect(registry.list(ctx)).rejects.toThrow("no database");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a cancelled handler wait for a nested allow, without cutting it short", async () => {
    const host = new AbortController();
    const inner = jobs(() => after(900));
    const result = calling(inner.registry, () => host.abort()).call(
      "outer.run",
      {},
      { ...ctx, signal: host.signal },
    );
    await vi.advanceTimersByTimeAsync(900);
    expect(await result).toMatchObject({ ok: true });
    expect(inner.handler).toHaveBeenCalledOnce();
  });

  it("ends a nested allow at its limit", async () => {
    const { registry, handler } = jobs(hang);
    const result = calling(registry).call("outer.run", {}, ctx);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject(timedOut);
    expect(handler).not.toHaveBeenCalled();
  });

  it("fails list and denied at the registry's limit, or at once when cancelled", async () => {
    // The operation's own short limit does not fail a list that answers in time.
    const slow = jobs(() => after(900), { operation: 10, registry: 1000 }).registry.list(ctx);
    await vi.advanceTimersByTimeAsync(900);
    expect((await slow).map((op) => op.name)).toEqual(["job.run", "job.look"]);

    const { registry } = jobs(hang);
    const reads = Promise.allSettled([registry.list(ctx), registry.denied(ctx)]);
    await vi.advanceTimersByTimeAsync(1000);
    const failure = { code: "WHOCALLS_TIMEOUT" };
    expect(await reads).toMatchObject([{ reason: { failure } }, { reason: { failure } }]);

    const host = new AbortController();
    const cancelled = Promise.allSettled([registry.list({ ...ctx, signal: host.signal })]);
    host.abort("gone");
    expect(await cancelled).toEqual([{ status: "rejected", reason: "gone" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reaches HTTP and MCP callers as a timeout", async () => {
    const { registry } = jobs(hang);
    const context = () => ({ app: null });
    const http = createHttpHandler(registry, { base: "/operations", context });
    const mcp = createMcpServer(registry, { context });
    const send = (method: string, params = {}) =>
      mcp.handle({ jsonrpc: "2.0", id: 1, method, params });
    const answers = Promise.all([
      http.fetch(new Request("https://jobs.example/operations")),
      http.fetch(
        new Request("https://jobs.example/operations/job.run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      ),
      send("tools/list"),
      send("tools/call", { name: "describe_operation", arguments: { name: "job.run" } }),
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    const [manifest, call, tools, described] = await answers;
    for (const response of [manifest, call]) {
      expect(response.status).toBe(504);
      expect(await response.json()).toMatchObject(timedOut);
    }
    expect(tools).toMatchObject({ error: { code: -32603 } });
    expect(described).toMatchObject({
      result: { isError: true, structuredContent: timedOut },
    });
  });
});

describe("ctx.call", () => {
  it("runs the nested operation through the pipeline, skipping only the exclusion", async () => {
    const ctx = operator({ caller: "mcp", confirmedByPerson: true });
    success(await call("flags.set", production, ctx));
    expect(ctx.app.store.notices).toEqual(["checkout is off in production."]);
  });

  it("throws the nested failure, and the outer write reports changed: unknown", async () => {
    const operation = defineOperation<App>();
    const nested = createRegistry(
      [
        ...operations,
        operation({
          name: "flags.announce",
          kind: "write",
          description: "Announces an empty notice.",
          input: toStandardJsonSchema(v.object({})),
          run: (_input, runCtx) => runCtx.call("notices.post", { text: "" }),
          report: () => "Announced.",
          mcp: { tool: "announce", title: "Announce" },
        }),
      ],
      registry.options,
    );
    const result = failure(await nested.call("flags.announce", {}, operator()));
    expect(result.changed).toBe("unknown");
    expect(result.failure.code).toBe("WHOCALLS_INVALID_INPUT");
    expect(result.failure.issues?.[0]?.path).toBe("text");
  });

  it("checks allow on the nested call with the same context", async () => {
    const events: CallEvent[] = [];
    const audited = createRegistry(operations, {
      ...registry.options,
      allow: (callCtx, op) =>
        op.name === "notices.post" && callCtx.app.role === "operator"
          ? { needs: "notice rights" }
          : true,
      onCall: (event) => void events.push(event),
    });
    const result = failure(await audited.call("flags.set", staging, operator()));
    expect(result).toMatchObject({ changed: "unknown", failure: { code: "WHOCALLS_NOT_ALLOWED" } });
    expect(events.map((event) => [event.result.operation, event.parent])).toEqual([
      ["notices.post", "flags.set"],
      ["flags.set", undefined],
    ]);
  });
});

describe("onCall", () => {
  it("receives every call with the caller, the people and the result", async () => {
    const events: CallEvent[] = [];
    const audited = createRegistry(operations, {
      ...registry.options,
      onCall: (event) => void events.push(event),
    });
    const ctx = operator({ actor: { id: "a1", kind: "agent" } });
    const result = await audited.call("flags.set", staging, ctx);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      caller: "cli",
      user: ctx.user,
      actor: ctx.actor,
      parent: undefined,
      result,
    });
    expect(events[0]?.result).toMatchObject({ operation: "notices.post", changed: "yes" });
  });

  it("gets the unexpected error the caller's failure leaves out, on the call that threw", async () => {
    const operation = defineOperation<App>();
    const input = toStandardJsonSchema(v.object({}));
    const error = new Error("connect postgres://admin:sk-123@db");
    const sync = operation({
      name: "flags.sync",
      kind: "read",
      description: "Reads every flag from the database.",
      input,
      run: () => {
        throw error;
      },
    });
    const refresh = operation({
      name: "flags.refresh",
      kind: "read",
      description: "Refreshes the flag list.",
      input,
      run: (_input, runCtx) => runCtx.call(sync, {}),
    });
    const events: CallEvent[] = [];
    const audited = createRegistry([sync, refresh], {
      name: "flags",
      version: "1.0.0",
      callers: ["cli"],
      onCall: (event) => void events.push(event),
    });
    const result = failure(await audited.call("flags.refresh", {}, operator()));
    expect(result.failure).toMatchObject({
      code: "WHOCALLS_FAILED",
      why: "flags.sync failed unexpectedly.",
    });
    expect(JSON.stringify(result)).not.toContain("sk-123");
    expect(events.map((event) => [event.result.operation, event.error])).toEqual([
      ["flags.sync", error],
      ["flags.refresh", undefined],
    ]);
  });

  it("swallows its errors", async () => {
    const audited = createRegistry(operations, {
      ...registry.options,
      onCall: () => Promise.reject(new Error("audit down")),
    });
    expect(success(await audited.call("flags.find", {}, operator())).ok).toBe(true);
  });

  describe("with writes the test lands by hand", () => {
    type Handler = (runCtx: RunContext<null>) => unknown;

    /** Reads named by key. Each audit write stays open until the test lands it. */
    function held(handlers: Record<string, Handler>, timeoutMs: Record<string, number> = {}) {
      const operation = defineOperation<null>();
      const finished: string[] = [];
      const open: { name: string; land(): void; fail(): void }[] = [];
      const jobs = createRegistry(
        Object.entries(handlers).map(([name, handler]) =>
          operation({
            name,
            kind: "read",
            summary: "Run.",
            description: "Runs.",
            input: toStandardJsonSchema(v.object({})),
            timeoutMs: timeoutMs[name],
            run: async (_input, runCtx) => handler(runCtx),
          }),
        ),
        {
          name: "jobs",
          version: "1.0.0",
          callers: ["cli"],
          onCall: ({ result }) => {
            finished.push(result.operation);
            return new Promise<void>((resolve, reject) => {
              open.push({
                name: result.operation,
                land: resolve,
                fail: () => reject(new Error("audit down")),
              });
            });
          },
        },
      );
      let result: Result | undefined;
      const start = async (extra: Partial<CallContext<null>> = {}) => {
        result = await jobs.call("outer.run", {}, { caller: "cli", app: null, ...extra });
      };
      return { start, finished, open, result: () => result };
    }
    // A macrotask runs after every pending microtask, so what has not happened by then is waiting.
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it("returns nested calls at once, and the outermost after every write at any depth", async () => {
      const { start, finished, open, result } = held({
        "outer.run": async (runCtx) => {
          await runCtx.call("middle.run", {});
          await runCtx.call("leaf.run", {});
        },
        "middle.run": (runCtx) => runCtx.call("leaf.run", {}),
        "leaf.run": () => null,
      });
      const done = start();
      await settle();
      expect(finished).toEqual(["leaf.run", "middle.run", "leaf.run", "outer.run"]);
      for (const write of open.toReversed()) {
        expect(result()).toBeUndefined();
        write.land();
        await settle();
      }
      await done;
      expect(result()?.ok).toBe(true);
    });

    it.each<[string, Handler, string]>([
      [
        "throws",
        () => {
          throw new Error("broken");
        },
        "WHOCALLS_FAILED",
      ],
      ["is cancelled", ({ signal }) => signal.throwIfAborted(), "WHOCALLS_FAILED"],
    ])("waits for nested writes when the outer call %s, though one fails", async (_, end, code) => {
      const controller = new AbortController();
      const { start, open, result } = held({
        "outer.run": async (runCtx) => {
          await runCtx.call("leaf.run", {});
          controller.abort();
          return end(runCtx);
        },
        "leaf.run": () => null,
      });
      const done = start({ signal: controller.signal });
      await settle();
      open[1]!.land();
      await settle();
      expect(result()).toBeUndefined();
      open[0]!.fail();
      await done;
      expect(failure(result()!).failure.code).toBe(code);
    });

    describe("when a nested write hangs", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it.each<[string, Handler, string | undefined]>([
        ["returns", () => null, undefined],
        ["never returns", () => new Promise(() => {}), "WHOCALLS_TIMEOUT"],
        ["is cancelled", ({ signal }) => signal.throwIfAborted(), "WHOCALLS_FAILED"],
      ])("ends at the time limit when the handler %s", async (_, end, code) => {
        const controller = new AbortController();
        const { start, open, result } = held({
          "outer.run": async (runCtx) => {
            await runCtx.call("leaf.run", {});
            controller.abort();
            return end(runCtx);
          },
          "leaf.run": () => null,
        });
        const done = start({ signal: controller.signal, timeoutMs: 1000 });
        await settle();
        open[1]?.land();
        vi.advanceTimersByTime(999);
        await settle();
        expect(result()).toBeUndefined();
        vi.advanceTimersByTime(1);
        await settle();
        open[1]!.land();
        await done;
        const ended = result()!;
        expect(ended.ok ? undefined : ended.failure.code).toBe(code);
        // Nobody waits for it now, so its failure must not become an unhandled rejection.
        open[0]!.fail();
        await settle();
      });

      it.each([true, false])(
        "waits for a queued timeout audit when a slot opens (outer awaits calls: %s)",
        async (awaitCalls) => {
          const { start, open, result } = held(
            {
              "outer.run": (ctx) => {
                const calls = Promise.all([
                  ...Array.from({ length: 8 }, () => ctx.call("leaf.run", {})),
                  ctx.call("slow.run", {}),
                ]);
                if (awaitCalls) return calls;
                // The outer handler leaves the calls running during its own audit.
                void calls.catch(() => undefined);
                return new Promise((resolve) => setTimeout(() => resolve(null), 1));
              },
              "leaf.run": () => null,
              "slow.run": () => new Promise(() => {}),
            },
            { "slow.run": 10 },
          );
          const done = start();
          await settle();
          await vi.advanceTimersByTimeAsync(10);
          expect(open.some((write) => write.name === "outer.run")).toBe(true);
          for (const write of open) write.land();
          await settle();
          expect(open.at(-1)?.name).toBe("slow.run");
          expect(result()).toBeUndefined();
          open.at(-1)!.land();
          await done;
          if (awaitCalls) expect(failure(result()!).failure.code).toBe("WHOCALLS_TIMEOUT");
          else expect(result()?.ok).toBe(true);
        },
      );

      it("keeps expired writes in their slots until they settle", async () => {
        const { start, open, result } = held(
          {
            "outer.run": async (ctx) => {
              for (let i = 0; i < 9; i++) {
                await ctx.call("middle.run", {});
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              return null;
            },
            "middle.run": (ctx) => ctx.call("leaf.run", {}),
            "leaf.run": () => null,
          },
          { "middle.run": 10 },
        );
        const done = start();
        await settle();
        for (let i = 0; i < 7; i++) {
          const middle = open.pop()!;
          expect(middle.name).toBe("middle.run");
          middle.land();
          await vi.advanceTimersByTimeAsync(20);
        }
        expect(open).toHaveLength(8);
        await vi.advanceTimersByTimeAsync(10);
        const outer = open.pop()!;
        expect(outer.name).toBe("outer.run");
        outer.land();
        await done;
        expect(failure(result()!).failure.code).toBe("WHOCALLS_TIMEOUT");
        expect(open).toHaveLength(8);
        open.shift()!.land();
        await settle();
        expect(open.at(-1)?.name).toBe("middle.run");
        for (const write of open) write.land();
      });

      it("ends at the limit of the nested call that made it when the outermost has none", async () => {
        const { start, finished, open, result } = held(
          {
            "outer.run": (runCtx) => runCtx.call("middle.run", {}),
            "middle.run": (runCtx) => runCtx.call("leaf.run", {}),
            "leaf.run": () => null,
          },
          { "middle.run": 1000 },
        );
        const done = start();
        await settle();
        expect(finished).toEqual(["leaf.run", "middle.run", "outer.run"]);
        open[1]!.land();
        open[2]!.land();
        await settle();
        expect(result()).toBeUndefined();
        vi.advanceTimersByTime(1000);
        await done;
        expect(result()?.ok).toBe(true);
      });
    });

    it("keeps at most 8 writes open for a handler that calls in turn", async () => {
      let returned = 0;
      const { start, open, result } = held({
        "outer.run": async (runCtx) => {
          for (; returned < 100; returned++) await runCtx.call("leaf.run", {});
        },
        "leaf.run": () => null,
      });
      const done = start();
      await settle();
      expect([returned, open.length]).toEqual([7, 8]);
      let most = 0;
      while (open.length) {
        most = Math.max(most, open.length);
        for (const write of open.splice(0)) write.land();
        await settle();
      }
      await done;
      expect([returned, most, result()?.ok]).toEqual([100, 8, true]);
    });

    it("does not wait for a nested call left running, which then waits for its own write", async () => {
      const gate = Promise.withResolvers<void>();
      let returned = false;
      const { start, finished, open, result } = held({
        "outer.run": (runCtx) => {
          void runCtx.call("late.run", {}).then(() => (returned = true));
          return null;
        },
        "late.run": () => gate.promise,
      });
      const done = start();
      await settle();
      open[0]!.land();
      await done;
      expect(result()?.ok).toBe(true);
      gate.resolve();
      await settle();
      expect(finished).toEqual(["outer.run", "late.run"]);
      expect(returned).toBe(false);
      // A rejected write nobody waits for would fail the run as an unhandled rejection.
      open[1]!.fail();
      await settle();
      expect(returned).toBe(true);
    });
  });
});

describe("registry.list and registry.get", () => {
  const names = async (ctx: CallContext<App>) => (await registry.list(ctx)).map((op) => op.name);

  it("lists what the caller is served and allowed", async () => {
    expect(await names(operator({ caller: "mcp" }))).toEqual([
      "flags.find",
      "flags.set",
      "flags.export",
    ]);
    expect(await names(operator({ caller: "ui" }))).toEqual([
      "flags.find",
      "flags.set",
      "notices.post",
      "flags.export",
      "cache.clear",
    ]);
    expect(await names(operator({ caller: "cli", app: createApp("viewer") }))).toEqual([
      "flags.find",
      "flags.export",
    ]);
    expect(
      await names(operator({ caller: "cli", actor: { id: "a", kind: "agent" } })),
    ).not.toContain("keys.rotate");
  });

  it("hides writes in read-only mode unless readOnlyWhen can make them read-only", async () => {
    expect(await names(operator({ readOnly: true }))).toEqual([
      "flags.find",
      "flags.export",
      "cache.clear",
    ]);
  });

  it("awaits an async allow, and list and call agree on it", async () => {
    const lookups: string[] = [];
    const looked = createRegistry(operations, {
      ...registry.options,
      // A section grant that has to be looked up, as in a host that reads it from a database.
      allow: async (ctx, op) => {
        lookups.push(op.name);
        await Promise.resolve();
        return op.kind === "read" || ctx.user?.id === "u1" ? true : { needs: "the flags section" };
      },
    });
    const stranger = operator({ caller: "http", user: { id: "u2" } });
    expect((await looked.list(stranger)).map((op) => op.name)).toEqual([
      "flags.find",
      "flags.export",
    ]);
    expect(lookups).toContain("flags.set");
    const set = { environment: "staging", flag: "checkout", state: "off" } as const;
    expect(failure(await looked.call("flags.set", set, stranger)).failure.needs).toBe(
      "the flags section",
    );
    expect(success(await looked.call("flags.set", set, operator({ caller: "http" }))).ok).toBe(
      true,
    );
  });

  it("names what list leaves out, and what the caller needs for each", async () => {
    const denied = async (ctx: CallContext<App>) =>
      (await registry.denied(ctx)).map(({ operation, needs }) => [operation.name, needs]);
    const viewer = { caller: "http", app: createApp("viewer"), user: { id: "u2" } };
    expect(await denied(viewer)).toEqual([
      ["flags.set", "the operator role"],
      ["notices.post", "the operator role"],
      ["cache.clear", "the operator role"],
      ["keys.rotate", "the operator role"],
    ]);
    // Read-only mode needs no allow to refuse, and a dry-runnable write stays listed.
    expect(await denied({ ...operator({ caller: "http" }), readOnly: true })).toEqual([
      ["flags.set", "a session that can write"],
      ["notices.post", "a session that can write"],
      ["keys.rotate", "a session that can write"],
    ]);
    const listed = await registry.list(viewer);
    expect(listed.length + (await registry.denied(viewer)).length).toBe(
      registry.operations.filter((op) => op.exclude?.http === undefined).length,
    );
  });

  it("gets an operation by name", () => {
    expect(registry.get("flags.set")?.kind).toBe("write");
    expect(registry.get("flags.nope")).toBeUndefined();
  });
});

describe("formatMatrix", () => {
  it("prints the operation by caller table", () => {
    expect(formatMatrix(registry)).toBe(
      [
        "| operation    | cli          | mcp           | http         | ui           |",
        "| ------------ | ------------ | ------------- | ------------ | ------------ |",
        "| flags.find   | flags find   | find_flags    | flags.find   | flags.find   |",
        "| flags.set    | flags set    | set_flag      | flags.set    | flags.set    |",
        "| notices.post | notices post | via flags.set | notices.post | notices.post |",
        "| flags.export | flags export | catalog       | flags.export | flags.export |",
        "| cache.clear  | cache clear  | excluded      | cache.clear  | cache.clear  |",
        "| keys.rotate  | keys rotate  | excluded      | keys.rotate  | excluded     |",
      ].join("\n"),
    );
  });
});

describe("types", () => {
  it("maps a registry type to its names, inputs and outputs", () => {
    type R = typeof registry;
    expectTypeOf<OperationName<R>>().toEqualTypeOf<
      "flags.find" | "flags.set" | "notices.post" | "flags.export" | "cache.clear" | "keys.rotate"
    >();
    expectTypeOf<OperationInput<R, "flags.set">>().toEqualTypeOf<{
      environment: "staging" | "production";
      flag: string;
      state: "on" | "off";
    }>();
    expectTypeOf<OperationInput<R, "flags.find">>().toEqualTypeOf<{
      query?: string | undefined;
      environment?: "staging" | "production" | undefined;
    }>();
    expectTypeOf<OperationOutput<R, "flags.set">>().toEqualTypeOf<Flag>();
    expectTypeOf<OperationOutput<R, "keys.rotate">>().toEqualTypeOf<{ version: number }>();
  });
});

describe("registry.call by name", () => {
  it("checks the input and types the output of a literal name", async () => {
    const result = await registry.call("flags.set", staging, operator());
    expectTypeOf(result).toEqualTypeOf<ResultOf<Flag, "write">>();
    expectTypeOf(await registry.call("keys.rotate", {}, operator())).toEqualTypeOf<
      ResultOf<{ version: number }, "destructive">
    >();
    // @ts-expect-error `mars` is not an environment
    await registry.call("flags.set", { environment: "mars" }, operator());
    // @ts-expect-error `flag` and `state` are missing
    await registry.call("flags.set", { environment: "staging" }, operator());
  });

  it("takes any input for a name known only as a string", async () => {
    const name: string = "flags.set";
    const result = await registry.call(name, { environment: "mars" }, operator());
    expectTypeOf(result).toEqualTypeOf<Result>();
    expect(result.ok).toBe(false);
  });
});
