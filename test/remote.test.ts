import { createHmac } from "node:crypto";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { checkInterfaces } from "../src/check.ts";
import { createCli } from "../src/cli.ts";
import { createHttpHandler } from "../src/http.ts";
import {
  OperationError,
  createRegistry,
  type HostContext,
  type Operation,
  type Registry,
  type Result,
} from "../src/index.ts";
import type { HttpManifest } from "../src/interfaces.ts";
import { createMcpServer, type JsonRpcResponse, type McpServer } from "../src/mcp.ts";
import { createRemoteRegistry, fetchManifest } from "../src/remote.ts";
import { createApp, type App } from "./example/app.ts";
import { grantKey, operations, registry } from "./example/registry.ts";

const BASE = "https://flags.example/operations";
// Both hosts hold it; in production a key pair or the platform's signed session does the same.
const SECRET = "shared by the two hosts";
const sign = (text: string) => createHmac("sha256", SECRET).update(text).digest("hex");

/** The app's own host: the example operations behind its HTTP handler, with the approval proof a local host may send. */
type RemoteApp = App & { approvalProof?: string };

function remoteHost(app: App) {
  const ops: readonly Operation<RemoteApp>[] = operations;
  const remote = createRegistry(ops, {
    name: "flags",
    version: "1.2.3",
    callers: ["cli", "mcp", "http", "ui"],
    allow: (ctx, op) =>
      op.kind === "read" || ctx.app.role === "operator" ? true : { needs: "the operator role" },
    approval: {
      // The proof covers this exact request; a grant stored here, as in the example, works too.
      check: ({ operation, inputHash, ctx }) =>
        ctx.app.approvalProof === sign(`${operation}\n${inputHash}`) ||
        ctx.app.grants.delete(grantKey(operation, inputHash, ctx.actor?.id)),
      url: ({ operation, inputHash }) =>
        `https://flags.example/approve?operation=${operation}&input=${inputHash}`,
    },
  });
  // The headers stand for a signed session; a real host verifies them before `context` runs.
  return createHttpHandler(remote, {
    context: (request) => {
      const user = request.headers.get("x-user");
      const actor = request.headers.get("x-actor");
      const proof = request.headers.get("x-approval");
      return {
        app: { ...app, ...(proof ? { approvalProof: proof } : {}) },
        ...(user ? { user: { id: user } } : {}),
        ...(actor ? { actor: { id: actor, kind: "agent" as const } } : {}),
      };
    },
  });
}

type Fetch = typeof globalThis.fetch;

/** The local host: no operations of its own, and the remote's over an in-memory `fetch`. */
async function remoteRegistry(app: App, fetch?: Fetch) {
  const handler = remoteHost(app);
  const reach: Fetch = fetch ?? ((input, init) => handler.fetch(new Request(input, init)));
  return createRemoteRegistry<undefined>({
    manifest: await fetchManifest({ baseUrl: BASE, fetch: reach, headers: { "x-user": "u1" } }),
    baseUrl: BASE,
    callers: ["cli", "mcp"],
    fetch: reach,
    headers: ({ ctx, call }) => ({
      ...(ctx.user ? { "x-user": ctx.user.id } : {}),
      ...(ctx.actor ? { "x-actor": ctx.actor.id } : {}),
      // A person said yes here; the remote gets a proof of this request, never the boolean.
      ...(ctx.confirmedByPerson && call
        ? { "x-approval": sign(`${call.operation}\n${call.inputHash}`) }
        : {}),
    }),
  });
}

function cliOf<A>(flags: Registry<A>, context: () => HostContext<A>) {
  let stdout = "";
  const cli = createCli(flags, {
    context,
    io: {
      env: {},
      stdin: Object.assign(new PassThrough().end(), { isTTY: false }),
      stdout: { write: (chunk) => void (stdout += chunk), isTTY: false },
      stderr: { write: () => {}, isTTY: false },
    },
  });
  return {
    cli,
    async run(argv: string[]) {
      stdout = "";
      const code = await cli.run(argv);
      return { code, stdout: stdout.replace(/"durationMs": ?\d+/g, '"durationMs": 0') };
    },
  };
}

const withoutDuration = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (key, field: unknown) => (key === "durationMs" ? 0 : field)));

describe("a remote registry", () => {
  it("serves the CLI the same Results and changes the same state as the registry itself", async () => {
    const localApp = createApp();
    const remoteApp = createApp();
    const local = cliOf(registry, () => ({ app: localApp, user: { id: "u1" } }));
    const remote = cliOf(await remoteRegistry(remoteApp), () => ({
      app: undefined,
      user: { id: "u1" },
    }));
    const set = (environment: string, flag = "checkout") => [
      "flags",
      "set",
      "--environment",
      environment,
      "--flag",
      flag,
      "--state",
      "off",
      "--json",
    ];
    const runs = [
      ["flags", "find", "--environment", "staging", "--json"],
      set("staging"),
      // Production needs approval: refused without a person, then run with --yes.
      set("production"),
      [...set("production"), "--yes"],
      // The handler's own failure, with its status, comes back untouched.
      set("staging", "nope"),
      [...set("staging"), "--read-only"],
      ["keys", "rotate", "--yes", "--json"],
      ["cache", "clear", "--json"],
      ["flags", "set", "--environment", "staging", "--json"],
    ];
    for (const argv of runs) {
      const expected = await local.run(argv);
      expect({ argv, ...(await remote.run(argv)) }).toEqual({ argv, ...expected });
    }
    expect(remoteApp.store).toEqual(localApp.store);
    expect(remoteApp.store.keyVersion).toBe(2);
  });

  it("serves MCP the same tools, instructions and Results", async () => {
    const localApp = createApp();
    const remoteApp = createApp();
    const context = { user: { id: "u1" }, actor: { id: "assistant", kind: "agent" as const } };
    const local = createMcpServer(registry, {
      instructions: "Find a flag before you set it.",
      context: () => ({ ...context, app: localApp }),
    });
    const remote = createMcpServer(await remoteRegistry(remoteApp), {
      instructions: "Find a flag before you set it.",
      context: () => ({ ...context, app: undefined }),
    });
    const ask = async (server: McpServer, method: string, params: Record<string, unknown>) =>
      withoutDuration(
        await server.handle({ jsonrpc: "2.0", id: 1, method, params }),
      ) as JsonRpcResponse;
    const requests: [string, Record<string, unknown>][] = [
      [
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      ],
      ["tools/list", {}],
      ["tools/call", { name: "find_flags", arguments: { environment: "production" } }],
      [
        "tools/call",
        { name: "set_flag", arguments: { environment: "staging", flag: "checkout", state: "off" } },
      ],
      [
        "tools/call",
        {
          name: "set_flag",
          arguments: { environment: "production", flag: "checkout", state: "off" },
        },
      ],
      ["tools/call", { name: "set_flag", arguments: { environment: "dev" } }],
      ["tools/call", { name: "describe_operation", arguments: { name: "flags.export" } }],
      [
        "tools/call",
        {
          name: "run_read_operation",
          arguments: { name: "flags.export", input: { environment: "staging" } },
        },
      ],
    ];
    for (const [method, params] of requests) {
      expect(await ask(remote, method, params)).toEqual(await ask(local, method, params));
    }
    expect(remoteApp.store).toEqual(localApp.store);
  });

  it("says what a caller lacks, as the remote's allow answers it", async () => {
    const server = createMcpServer(await remoteRegistry(createApp("viewer")), {
      context: () => ({ app: undefined, user: { id: "u2" } }),
    });
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    expect(response).toMatchObject({
      result: {
        instructions: "Not listed for this session:\n- set_flag: needs the operator role.",
      },
    });
  });

  it("passes the check with the interfaces built on it", async () => {
    const flags = await remoteRegistry(createApp());
    const { cli } = cliOf(flags, () => ({ app: undefined }));
    const server = createMcpServer(flags, { context: () => ({ app: undefined }) });
    expect(checkInterfaces(flags, { cli: cli.surface(), mcp: server.surface() }).problems).toEqual(
      [],
    );
  });

  it("checks this caller's exclusions before it sends anything", async () => {
    const sent: string[] = [];
    const handler = remoteHost(createApp());
    const flags = await remoteRegistry(createApp(), async (input, init) => {
      const request = new Request(input, init);
      sent.push(`${request.method} ${new URL(request.url).pathname}`);
      return handler.fetch(request);
    });
    sent.length = 0;
    const ctx = { caller: "mcp", app: undefined, user: { id: "u1" } };
    expect(await flags.call("cache.clear", {}, ctx)).toMatchObject({
      failure: { code: "WHOCALLS_EXCLUDED" },
    });
    expect(await flags.call("notices.post", { text: "hi" }, ctx)).toMatchObject({
      failure: { code: "WHOCALLS_EXCLUDED", why: expect.stringContaining("flags.set") },
    });
    expect(await flags.call("flags.sett", {}, ctx)).toMatchObject({
      failure: { code: "WHOCALLS_UNKNOWN_OPERATION", fix: expect.stringContaining("flags.set") },
    });
    expect(sent).toEqual([]);
    expect((await flags.list(ctx)).map((op) => op.name)).toEqual([
      "flags.find",
      "flags.set",
      "flags.export",
    ]);
  });

  it("sends the input as it is and never a confirmation flag", async () => {
    const seen: Request[] = [];
    const handler = remoteHost(createApp());
    const flags = await remoteRegistry(createApp(), async (input, init) => {
      const request = new Request(input, init);
      seen.push(request.clone());
      return handler.fetch(request);
    });
    const input = { environment: "production", flag: "checkout", state: "off" };
    const ctx = { caller: "cli", app: undefined, user: { id: "u1" }, confirmedByPerson: true };
    expect(await flags.call("flags.set", input, ctx)).toMatchObject({ ok: true, changed: "yes" });
    const request = seen.at(-1)!;
    expect(await request.json()).toEqual(input);
    expect([...request.headers.keys()].sort()).toEqual(["content-type", "x-approval", "x-user"]);
  });

  const manifest: HttpManifest = {
    name: "jobs",
    version: "1.0.0",
    operations: [
      {
        name: "jobs.import",
        kind: "write",
        summary: "Imports.",
        description: "Imports.",
        inputSchema: { type: "object" },
        longRunning: true,
      },
      {
        name: "jobs.status",
        kind: "read",
        summary: "Status.",
        description: "Status.",
        inputSchema: { type: "object" },
      },
    ],
    denied: [],
  };
  const ok = (operation: string): Result => ({
    ok: true,
    operation,
    changed: "no",
    output: {},
    durationMs: 1,
  });
  const ctx = { caller: "cli", app: undefined };

  it("does not mistake a status response for a successful import", async () => {
    const jobs = createRemoteRegistry({
      manifest,
      baseUrl: BASE,
      callers: ["cli"],
      fetch: async () => Response.json(ok("jobs.status")),
    });
    expect(await jobs.call("jobs.import", {}, ctx)).toMatchObject({
      ok: false,
      operation: "jobs.import",
      changed: "unknown",
      failure: { code: "WHOCALLS_BAD_RESPONSE" },
    });
  });

  it("sends nothing for a call cancelled before the request", async () => {
    const fetch = vi.fn<Fetch>();
    const jobs = createRemoteRegistry({ manifest, baseUrl: BASE, callers: ["cli"], fetch });
    expect(
      await jobs.call("jobs.import", {}, { ...ctx, signal: AbortSignal.abort() }),
    ).toMatchObject({ changed: "no", failure: { code: "WHOCALLS_CANCELLED" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stops waiting at its timeout, unless the operation is long running", async () => {
    // Answers after 50 ms, or fails when the call's signal aborts first.
    const slow: Fetch = (input, init) =>
      new Promise((resolve, reject) => {
        // Header preparation can outlast the deadline, and abort events are not replayed.
        init?.signal?.throwIfAborted();
        const name = new URL(new Request(input).url).pathname.split("/").at(-1)!;
        const timer = setTimeout(() => resolve(Response.json(ok(name))), 50);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        });
      });
    const jobs = createRemoteRegistry({
      manifest,
      baseUrl: BASE,
      callers: ["cli"],
      fetch: slow,
      timeoutMs: 10,
    });
    expect(await jobs.call("jobs.status", {}, ctx)).toMatchObject({
      ok: false,
      changed: "no",
      failure: {
        code: "WHOCALLS_TIMEOUT",
        why: `jobs.status got no answer from ${BASE} within 10 ms.`,
      },
    });
    expect(await jobs.call("jobs.import", {}, ctx)).toEqual(ok("jobs.import"));

    const cli =
      (registry: Registry<undefined>) =>
      async (...argv: string[]) => {
        let stdout = "";
        const code = await createCli(registry, {
          context: () => ({ app: undefined }),
          io: {
            env: {},
            stdin: Object.assign(new PassThrough(), { isTTY: false }).end(),
            stdout: { write: (chunk) => void (stdout += chunk), isTTY: false },
            stderr: { write: () => {}, isTTY: false },
          },
        }).run(argv);
        return { code, result: JSON.parse(stdout) };
      };
    // --timeout replaces the remote's limit in both directions, and bounds a long-running call too.
    expect(await cli(jobs)("jobs", "status", "--timeout", "200")).toMatchObject({
      code: 0,
      result: { ok: true },
    });
    const patient = cli(
      createRemoteRegistry({ manifest, baseUrl: BASE, callers: ["cli"], fetch: slow }),
    );
    expect(await patient("jobs", "status", "--timeout", "10")).toMatchObject({
      result: {
        changed: "no",
        failure: {
          code: "WHOCALLS_TIMEOUT",
          why: `jobs.status got no answer from ${BASE} within 10 ms.`,
        },
      },
    });
    expect(await patient("jobs", "import", "--timeout", "10")).toMatchObject({
      result: { changed: "unknown", failure: { code: "WHOCALLS_TIMEOUT" } },
    });
  });

  describe("reading what the caller may use from a remote that hangs", () => {
    const access = '{"operations":[{"name":"jobs.import"}],"denied":[]}';
    const never: Fetch = (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.throwIfAborted();
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    /** Sends `sent` of the body and nothing more. */
    const stalled =
      (sent: string): Fetch =>
      async (_, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              if (sent) controller.enqueue(new TextEncoder().encode(sent));
              init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
            },
          }),
        );
    const catalog: HttpManifest = {
      ...manifest,
      operations: manifest.operations.map((entry) => ({ ...entry, mcp: { catalog: true } })),
    };
    const jobsOver = (fetch: Fetch, timeoutMs?: number) =>
      createRemoteRegistry<undefined>({
        manifest: catalog,
        baseUrl: BASE,
        callers: ["cli", "mcp", "http"],
        fetch,
        timeoutMs,
      });
    const why = (ms: number) => `Remote access read got no complete answer within ${ms} ms.`;

    it.each([
      ["never answers", never],
      ["stalls after the headers", stalled("")],
      ["stalls in the body", stalled(access.slice(0, 20))],
    ])("stops at the call limit when it %s", async (_, hang) => {
      const fetch = vi.fn(hang);
      const jobs = jobsOver(fetch, 10);
      const failure = { code: "WHOCALLS_TIMEOUT", why: why(10) };
      await expect(jobs.list(ctx)).rejects.toMatchObject({ failure });
      await expect(jobs.denied(ctx)).rejects.toMatchObject({ failure });

      const server = createMcpServer(jobs, { context: () => ({ app: undefined }) });
      const ask = (method: string, params: Record<string, unknown>) =>
        server.handle({ jsonrpc: "2.0", id: 1, method, params });
      expect(await ask("tools/list", {})).toMatchObject({ error: { code: -32603 } });
      expect(
        await ask("initialize", { protocolVersion: "2025-11-25", capabilities: {} }),
      ).toMatchObject({ error: { code: -32603 } });
      // The check before a long-running call is not long itself, and the call is never sent.
      fetch.mockClear();
      expect(
        await ask("tools/call", {
          name: "run_write_operation",
          arguments: { name: "jobs.import" },
        }),
      ).toMatchObject({
        result: {
          isError: true,
          structuredContent: { operation: "jobs.import", changed: "no", failure },
        },
      });
      expect(fetch).toHaveBeenCalledTimes(1);

      const { code, stdout } = await cliOf(jobs, () => ({ app: undefined })).run([
        "--help",
        "--json",
      ]);
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ changed: "no", failure });

      const handler = createHttpHandler(jobs, { context: () => ({ app: undefined }) });
      const response = await handler.fetch(new Request(BASE));
      expect(response.status).toBe(504);
      expect(await response.json()).toMatchObject({ failure });
    });

    it("takes the context's timeoutMs in place of the limit, and still stops with its signal", async () => {
      await expect(jobsOver(never).list({ ...ctx, timeoutMs: 10 })).rejects.toThrow(why(10));
      const abort = new AbortController();
      const listed = jobsOver(never).list({ ...ctx, signal: abort.signal });
      const reason = new Error("The client left.");
      abort.abort(reason);
      await expect(listed).rejects.toBe(reason);
    });

    it("stops waiting for headers and never sends the expired request", async () => {
      const headers = Promise.withResolvers<Headers>();
      const fetch = vi.fn<Fetch>();
      const jobs = createRemoteRegistry({
        manifest,
        baseUrl: BASE,
        callers: ["cli"],
        fetch,
        headers: () => headers.promise,
        timeoutMs: 10,
      });
      await expect(jobs.list(ctx)).rejects.toThrow(why(10));
      headers.resolve(new Headers());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetch).not.toHaveBeenCalled();
    });

    it("waits 30 seconds by default, for the manifest too, and leaves no timer behind", async () => {
      vi.useFakeTimers();
      try {
        const list = (fetch: Fetch) => jobsOver(fetch).list(ctx);
        const manifestOf = (fetch: Fetch) => fetchManifest({ baseUrl: BASE, fetch });
        const cancel = vi.fn();
        const silent = `Remote manifest sent nothing for 30000 ms.`;
        for (const [read, hang, message] of [
          [list, never, why(30_000)],
          [
            list,
            async () => {
              await new Promise((resolve) => setTimeout(resolve, 30_001));
              return new Response(access);
            },
            why(30_000),
          ],
          [manifestOf, async () => new Response(new ReadableStream()), silent],
          [list, async () => new Response(new ReadableStream({ cancel })), why(30_000)],
          [manifestOf, never, silent],
          [manifestOf, stalled(""), silent],
          [manifestOf, stalled(access.slice(0, 20)), silent],
        ] as const) {
          const settled = vi.fn();
          const hung = read(hang).catch(settled);
          await vi.advanceTimersByTimeAsync(29_999);
          expect(settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(1);
          await hung;
          expect(settled.mock.lastCall?.[0]).toMatchObject({ message });

          await read(async () => new Response(access));
          expect(vi.getTimerCount()).toBe(0);
        }
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reads a manifest that keeps arriving past 30 seconds, but not an access answer", async () => {
      vi.useFakeTimers();
      try {
        const body = JSON.stringify({ ...catalog, name: "jöbs" });
        /** The headers after 20 seconds, then a piece of the body every 20 seconds. */
        const steady: Fetch = async (_, init) => {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          const bytes = new TextEncoder().encode(body);
          let sent = 0;
          return new Response(
            new ReadableStream({
              start: (controller) =>
                init?.signal?.addEventListener("abort", () =>
                  controller.error(init.signal?.reason),
                ),
              async pull(controller) {
                await new Promise((resolve) => setTimeout(resolve, 20_000));
                if (init?.signal?.aborted) return;
                controller.enqueue(bytes.slice(sent, (sent += 100)));
                if (sent >= bytes.length) controller.close();
              },
            }),
          );
        };
        const read = fetchManifest({ baseUrl: BASE, fetch: steady });
        const listed = expect(jobsOver(steady).list(ctx)).rejects.toThrow(why(30_000));
        await vi.runAllTimersAsync();
        await listed;
        expect(await read).toEqual({ ...catalog, name: "jöbs" });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("hides the text of an OperationError that the host's own code throws", async () => {
      const local = createRegistry(operations, {
        ...registry.options,
        allow: () => {
          throw new OperationError({ code: "DB_DOWN", why: "password hunter2" });
        },
      });
      const { stdout } = await cliOf(local, () => ({ app: createApp() })).run(["--help", "--json"]);
      expect(stdout).toContain("WHOCALLS_HOST_FAILED");
      expect(stdout).not.toContain("hunter2");
    });
  });

  it("fails as unknown when the remote cannot be reached or answers without a Result", async () => {
    const down = createRemoteRegistry({
      manifest,
      baseUrl: BASE,
      callers: ["cli"],
      fetch: () => Promise.reject(new TypeError("fetch failed with token sk-123")),
    });
    expect(await down.call("jobs.import", {}, ctx)).toMatchObject({
      ok: false,
      changed: "unknown",
      failure: {
        code: "WHOCALLS_REMOTE_FAILED",
        why: `jobs.import could not reach ${BASE}.`,
      },
    });
    const locked = createRemoteRegistry({
      manifest,
      baseUrl: BASE,
      callers: ["cli"],
      fetch: async () => new Response("Unauthorized", { status: 401 }),
    });
    expect(await locked.call("jobs.status", {}, ctx)).toMatchObject({
      ok: false,
      changed: "no",
      failure: {
        code: "WHOCALLS_BAD_RESPONSE",
        why: `${BASE} answered jobs.status with HTTP 401 and no whocalls Result.`,
        status: 401,
      },
    });
    await expect(locked.list(ctx)).rejects.toThrow(`GET ${BASE} answered 401.`);
  });

  it("sees a permission that changed since the last request", async () => {
    const app = createApp("viewer");
    const flags = await remoteRegistry(app);
    const names = async () => (await flags.list(ctx)).map((op) => op.name);
    expect(await names()).not.toContain("flags.set");
    expect((await flags.denied(ctx)).map(({ operation }) => operation.name)).toContain("flags.set");
    app.role = "operator";
    expect(await names()).toContain("flags.set");
    expect(await flags.denied(ctx)).toEqual([]);
    app.role = "viewer";
    expect(await names()).not.toContain("flags.set");
  });

  it("asks for read-only access in read-only mode", async () => {
    const flags = await remoteRegistry(createApp());
    const readOnly = { ...ctx, readOnly: true };
    expect((await flags.list(readOnly)).map((op) => op.name)).not.toContain("flags.set");
    expect((await flags.denied(readOnly)).map(({ operation }) => operation.name)).toContain(
      "flags.set",
    );
  });

  it("does not run a catalog operation when the access request fails", async () => {
    for (const fail of [
      () => Promise.reject(new TypeError("fetch failed with token sk-123")),
      async () => new Response("Unauthorized", { status: 401 }),
      // The connection drops halfway through the answer.
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('{"operations":[{"name":"flags.export"}'),
              );
              controller.error(new TypeError("terminated sk-123"));
            },
          }),
        ),
    ]) {
      const handler = remoteHost(createApp());
      const sent: string[] = [];
      let failing = false;
      const flags = await remoteRegistry(createApp(), (input, init) => {
        const request = new Request(input, init);
        sent.push(request.method);
        return failing ? fail() : handler.fetch(request);
      });
      failing = true;
      sent.length = 0;
      await expect(flags.list(ctx)).rejects.toThrow();
      const server = createMcpServer(flags, { context: () => ({ app: undefined }) });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "run_read_operation", arguments: { name: "flags.export", input: {} } },
      });
      const text = JSON.stringify(response);
      expect(text).toContain("WHOCALLS_HOST_FAILED");
      expect(text).not.toContain("sk-123");
      expect(sent).toEqual(["GET", "GET"]);
    }
  });

  it("downloads a small fraction of a large manifest for a catalog call", async () => {
    const many = createRegistry(
      Array.from({ length: 300 }, (_, i) => ({
        ...operations[0],
        name: `flags.find${i}`,
        mcp: { catalog: true as const },
        cli: undefined,
      })),
      { name: "flags", version: "1.0.0", callers: ["mcp", "http"] },
    );
    const app = createApp();
    const handler = createHttpHandler(many, { context: () => ({ app }) });
    let bytes = 0;
    const counted: Fetch = async (input, init) => {
      const response = await handler.fetch(new Request(input, init));
      bytes += (await response.clone().arrayBuffer()).byteLength;
      return response;
    };
    const manifest = await fetchManifest({ baseUrl: BASE, fetch: counted });
    const full = bytes;
    bytes = 0;
    const server = createMcpServer(
      createRemoteRegistry({ manifest, baseUrl: BASE, callers: ["mcp"], fetch: counted }),
      { context: () => ({ app: undefined }) },
    );
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "run_read_operation",
        arguments: { name: "flags.find7", input: { environment: "staging" } },
      },
    });
    expect(response).toMatchObject({ result: { structuredContent: { ok: true } } });
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(full / 10);
  });

  describe("one catalog operation among many", () => {
    /** 50 catalog operations; `strip` drops `operation`, so the server answers with the full view. */
    async function catalog(strip = false) {
      const checks: string[] = [];
      const sent: { url: URL; readOnly: string | null; signal: AbortSignal | null | undefined }[] =
        [];
      const denied = new Set<string>();
      const throwing = new Set<string>();
      const many = createRegistry(
        Array.from({ length: 50 }, (_, i) => ({
          ...operations[0],
          name: `flags.find${i}`,
          mcp: { catalog: true as const },
          cli: undefined,
          ...(i === 6 ? { kind: "write" as const, report: () => "Wrote." } : {}),
          ...(i === 9 ? { exclude: { http: "Only in the app." } } : {}),
        })),
        {
          name: "flags",
          version: "1.0.0",
          callers: ["mcp", "http"],
          allow: async (_, op) => {
            checks.push(op.name);
            if (throwing.has(op.name)) throw new Error("db password hunter2");
            return denied.has(op.name) ? { needs: "the beta" } : true;
          },
        },
      );
      const app = createApp();
      const handler = createHttpHandler(many, { context: () => ({ app }) });
      const definitions: HttpManifest = {
        name: "flags",
        version: "1.0.0",
        operations: many.operations.map(({ name, kind, summary, description }) => ({
          name,
          kind,
          summary,
          description,
          inputSchema: { type: "object" },
          mcp: { catalog: true },
        })),
        denied: [],
      };
      const abort = new AbortController();
      const server = (readOnly = false) =>
        createMcpServer(
          createRemoteRegistry({
            manifest: definitions,
            baseUrl: BASE,
            callers: ["mcp"],
            fetch: (input, init) => {
              const request = new Request(input, init);
              const url = new URL(request.url);
              sent.push({
                url,
                readOnly: request.headers.get("whocalls-read-only"),
                signal: init?.signal,
              });
              if (strip) url.searchParams.delete("operation");
              return handler.fetch(new Request(url, request));
            },
          }),
          { context: () => ({ app: undefined, readOnly, signal: abort.signal }) },
        );
      const ask = async (tool: string, name: string, readOnly?: boolean) => {
        checks.length = 0;
        sent.length = 0;
        const response = await server(readOnly).handle({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: { name, input: { environment: "staging" } } },
        });
        return JSON.stringify(withoutDuration(response));
      };
      return { ask, checks, sent, denied, throwing, abort };
    }

    it("checks that operation alone, before the call and in it", async () => {
      const { ask, checks, sent, abort } = await catalog();
      expect(await ask("run_read_operation", "flags.find7")).toContain('"ok":true');
      expect(checks).toEqual(["flags.find7", "flags.find7"]);
      expect(sent.map(({ url }) => url.pathname + url.search)).toEqual([
        "/operations?view=access&operation=flags.find7",
        "/operations/flags.find7",
      ]);

      expect(await ask("describe_operation", "flags.find7", true)).toContain("inputSchema");
      expect(checks).toEqual(["flags.find7"]);
      expect(sent.map(({ readOnly }) => readOnly)).toEqual(["1"]);
      expect(sent[0]?.signal?.aborted).toBe(false);
      abort.abort();
      expect(sent[0]?.signal?.aborted).toBe(true);
    });

    it("gives a denied, hidden, unknown or failing operation the answer the full view gives", async () => {
      const narrowed = await catalog();
      const older = await catalog(true);
      for (const { denied } of [narrowed, older]) denied.add("flags.find7");
      for (const [name, answer] of [
        ["flags.find5", "flags.find5"],
        ["flags.find7", "It needs the beta."],
        ["flags.find9", "WHOCALLS_NOT_IN_CATALOG"],
        ["flags.nope", "WHOCALLS_NOT_IN_CATALOG"],
        ["flags.find8", "WHOCALLS_HOST_FAILED"],
      ] as const) {
        if (name === "flags.find8") {
          for (const { throwing } of [narrowed, older]) throwing.add(name);
        }
        for (const tool of ["run_read_operation", "run_write_operation", "describe_operation"]) {
          const text = await narrowed.ask(tool, name);
          expect(text).toContain(answer);
          expect(text).not.toContain("hunter2");
          expect(text).toEqual(await older.ask(tool, name));
        }
      }
    });
  });

  it("reads the named entry when an older server answers with the full view", async () => {
    const sent: string[] = [];
    const stub = (name: string) => ({
      ...manifest.operations[1]!,
      name,
      mcp: { catalog: true as const },
    });
    const server = createMcpServer(
      createRemoteRegistry({
        manifest: { ...manifest, operations: ["jobs.a", "jobs.b", "jobs.c", "jobs.é&x"].map(stub) },
        baseUrl: BASE,
        callers: ["mcp"],
        fetch: async (input) => {
          sent.push(new Request(input).url);
          return Response.json({
            operations: [{ name: "jobs.a" }, { name: "jobs.é&x" }],
            denied: [{ name: "jobs.b", needs: "the beta" }],
          });
        },
      }),
      { context: () => ({ app: undefined }) },
    );
    const describeOne = async (name: string) =>
      JSON.stringify(
        await server.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "describe_operation", arguments: { name } },
        }),
      );
    expect(await describeOne("jobs.a")).toContain("inputSchema");
    expect(await describeOne("jobs.b")).toContain("It needs the beta.");
    expect(await describeOne("jobs.c")).toContain("WHOCALLS_NOT_IN_CATALOG");
    expect(await describeOne("jobs.é&x")).toContain("inputSchema");
    expect(sent.at(-1)).toBe(`${BASE}?view=access&operation=jobs.%C3%A9%26x`);
  });
});
