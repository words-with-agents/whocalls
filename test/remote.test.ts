import { createHmac } from "node:crypto";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { checkInterfaces } from "../src/check.ts";
import { createCli } from "../src/cli.ts";
import { createHttpHandler } from "../src/http.ts";
import {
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

  it("stops waiting at its timeout, unless the operation is long running", async () => {
    // Answers after 50 ms, or fails when the call's signal aborts first.
    const slow: Fetch = (input, init) =>
      new Promise((resolve, reject) => {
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
});
