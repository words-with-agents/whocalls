import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { checkMcpToolList, fetchMcpToolList } from "is-mcp-ok";
import * as v from "valibot";
import { describe, expect, it, vi } from "vite-plus/test";
import { checkInterfaces } from "../src/check.ts";
import { createHttpHandler } from "../src/http.ts";
import {
  createRegistry,
  defineOperation,
  OperationDefinitionError,
  type HostContext,
  type Registry,
  type RegistryOptions,
} from "../src/index.ts";
import { createMcpServer, type JsonRpcResponse, type McpServer, type McpTool } from "../src/mcp.ts";
import { createRemoteRegistry, fetchManifest } from "../src/remote.ts";
import { createApp, type App } from "./example/app.ts";
import { grantKey, operations, registry } from "./example/registry.ts";

const URL_ = "http://flags.test/mcp";
const MODERN = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

const staging = { environment: "staging", flag: "checkout", state: "off" };
const production = { environment: "production", flag: "checkout", state: "off" };

function setup(ctx: Partial<HostContext<App>> = {}, flags: Registry<App> = registry) {
  const app = ctx.app ?? createApp();
  const server = createMcpServer(flags, {
    instructions: "Find a flag before you set it.",
    context: () => ({ user: { id: "u1", name: "Ada" }, ...ctx, app }),
    origins: ["https://console.flags.test"],
  });
  return { app, server };
}

/** Where `value` or anything inside it can still be changed. */
function unfrozenPaths(value: unknown, path = "$"): string[] {
  if (value === null || typeof value !== "object") return [];
  const inside = Object.entries(value).flatMap(([key, item]) =>
    unfrozenPaths(item, `${path}.${key}`),
  );
  return Object.isFrozen(value) ? inside : [path, ...inside];
}

function post(server: McpServer, body: unknown, headers: Record<string, string> = {}) {
  return server.fetch(
    new Request(URL_, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

/** A 2026-07-28 request over HTTP, with the headers that repeat its body. */
async function modern(
  server: McpServer,
  method: string,
  params: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = {},
) {
  const response = await post(
    server,
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { [VERSION_KEY]: MODERN, [CAPABILITIES_KEY]: capabilities } },
    },
    {
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
  );
  return { status: response.status, body: (await response.json()) as JsonRpcResponse };
}

/** A legacy request through `handle`. */
async function rpc(server: McpServer, method: string, params?: Record<string, unknown>) {
  const response = await server.handle({ jsonrpc: "2.0", id: 7, method, params });
  if (!response) throw new Error(`no response to ${method}`);
  return response;
}

function resultOf(response: JsonRpcResponse) {
  if ("error" in response) throw new Error(`expected a result, got ${JSON.stringify(response)}`);
  return response.result;
}

function errorOf(response: JsonRpcResponse) {
  if (!("error" in response)) throw new Error(`expected an error, got ${JSON.stringify(response)}`);
  return response.error;
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: true;
}

async function call(server: McpServer, name: string, args: Record<string, unknown> = {}) {
  return resultOf(
    await rpc(server, "tools/call", { name, arguments: args }),
  ) as unknown as ToolResult;
}

const listTools = async (server: McpServer) =>
  resultOf(await rpc(server, "tools/list")).tools as McpTool[];
const toolNames = async (server: McpServer) => (await listTools(server)).map((tool) => tool.name);

describe("what a caller does not see", () => {
  const initialize = {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  };

  it("names each hidden tool and what it needs, after the host's instructions", async () => {
    const { server } = setup({ app: createApp("viewer") });
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: initialize,
    });
    expect(resultOf(response!).instructions).toBe(
      "Find a flag before you set it.\n\nNot listed for this session:\n- set_flag: needs the operator role.",
    );
    const { body } = await modern(setup({ readOnly: true }).server, "server/discover");
    expect(resultOf(body).instructions).toBe(
      "Find a flag before you set it.\n\nNot listed for this session:\n- set_flag: needs a session that can write.",
    );
  });

  it("says what a catalog operation needs when describe or a runner names it", async () => {
    const purge = defineOperation()({
      name: "cache.purge",
      kind: "write",
      description: "Purges the cache.",
      input: toStandardJsonSchema(v.object({})),
      run: () => ({}),
      report: () => "Purged.",
      mcp: { catalog: true },
    });
    const server = createMcpServer(
      createRegistry([purge], { name: "cache", version: "1.0.0", callers: ["mcp"] }),
      { context: () => ({ app: undefined, readOnly: true }) },
    );
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "describe_operation", arguments: { name: "cache.purge" } },
    });
    expect(resultOf(response!).structuredContent).toMatchObject({
      failure: {
        code: "WHOCALLS_NOT_ALLOWED",
        why: "cache.purge is a catalog operation this caller may not use.",
        fix: "It needs a session that can write.",
        needs: "a session that can write",
      },
    });
    const unknown = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "describe_operation", arguments: { name: "cache.nope" } },
    });
    expect(resultOf(unknown!).structuredContent).toMatchObject({
      failure: { code: "WHOCALLS_NOT_IN_CATALOG" },
    });
  });

  it("adds nothing for a caller who sees every tool, and needs no host instructions", async () => {
    const server = createMcpServer(registry, {
      context: () => ({ app: createApp("operator"), user: { id: "u1" } }),
    });
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: initialize,
    });
    expect(resultOf(response!)).not.toHaveProperty("instructions");
  });
});

describe("handshake", () => {
  it("answers server/discover for 2026-07-28 over fetch", async () => {
    const { server } = setup();
    const { status, body } = await modern(server, "server/discover");
    expect(status).toBe(200);
    expect(resultOf(body)).toEqual({
      resultType: "complete",
      supportedVersions: [MODERN, "2025-11-25", "2025-06-18"],
      capabilities: { tools: {} },
      instructions: "Find a flag before you set it.",
      ttlMs: 0,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "flags", version: "1.2.3" } },
    });
  });

  it("negotiates initialize for the two revisions before it", async () => {
    const { server } = setup();
    for (const version of ["2025-11-25", "2025-06-18"]) {
      const response = await post(server, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      });
      expect(response.status).toBe(200);
      expect(resultOf((await response.json()) as JsonRpcResponse)).toEqual({
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "flags", version: "1.2.3" },
        instructions: "Find a flag before you set it.",
      });
    }
    const older = resultOf(await rpc(server, "initialize", { protocolVersion: "2024-11-05" }));
    expect(older.protocolVersion).toBe("2025-11-25");
  });

  it("accepts notifications with 202 and no body, and answers ping", async () => {
    const { server } = setup();
    const response = await post(server, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
    expect(await rpc(server, "ping")).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
  });

  it("answers GET and DELETE with 405, since it offers no stream and no session", async () => {
    const { server } = setup();
    for (const method of ["GET", "DELETE"]) {
      const response = await server.fetch(new Request(URL_, { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
  });

  it("refuses a foreign Origin with 403, and lets its own and listed origins through", async () => {
    const { server } = setup();
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(server, ping, { origin: "https://evil.test" })).status).toBe(403);
    expect((await post(server, ping, { origin: "http://flags.test" })).status).toBe(200);
    expect((await post(server, ping, { origin: "https://console.flags.test" })).status).toBe(200);
  });
});

describe("tools/list", () => {
  it("lists declared tools and the catalog, and never via, excluded or not-allowed operations", async () => {
    const { server } = setup();
    expect(await toolNames(server)).toEqual([
      "find_flags",
      "set_flag",
      "search_operations",
      "describe_operation",
      "run_read_operation",
    ]);
    const viewer = setup({ app: createApp("viewer") }).server;
    expect(await toolNames(viewer)).not.toContain("set_flag");
  });

  it("gives each tool its title, description, input schema and hints from the kind", async () => {
    const { server } = setup();
    const { body } = await modern(server, "tools/list");
    const { tools } = resultOf(body) as { tools: Record<string, unknown>[] };
    expect(resultOf(body).resultType).toBe("complete");
    expect(tools[1]).toMatchObject({
      name: "set_flag",
      title: "Set a flag",
      description: registry.get("flags.set")?.description,
      inputSchema: {
        type: "object",
        properties: { environment: { enum: ["staging", "production"] }, state: {} },
        required: ["environment", "flag", "state"],
      },
      annotations: {
        title: "Set a flag",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    });
    expect(tools[0]?.annotations).toEqual({ title: "Find flags", readOnlyHint: true });
    expect(tools[2]?.description).toMatch(/in these groups: flags\./);
  });

  it("leaves write tools out in read-only mode", async () => {
    expect(await toolNames(setup({ readOnly: true }).server)).toEqual([
      "find_flags",
      "search_operations",
      "describe_operation",
      "run_read_operation",
    ]);
  });

  it("throws at startup for a tool whose input is not an object", () => {
    const operation = defineOperation();
    const scalar = createRegistry(
      [
        operation({
          name: "echo.say",
          kind: "read",
          description: "Says it.",
          input: toStandardJsonSchema(v.string()),
          run: (input) => input,
          mcp: { tool: "say", title: "Say" },
        }),
      ],
      { name: "echo", version: "1.0.0", callers: ["mcp"] },
    );
    expect(() => createMcpServer(scalar, { context: () => ({ app: undefined }) })).toThrow(
      OperationDefinitionError,
    );
  });

  it("passes is-mcp-ok, read over Streamable HTTP", async () => {
    const { server } = setup();
    const list = await fetchMcpToolList(URL_, {
      fetch: (input, init) => server.fetch(new Request(input, init)),
    });
    expect(list.tools.map((tool) => tool.name)).toEqual(await toolNames(server));
    const findings = checkMcpToolList(list).filter((finding) => finding.severity !== "info");
    expect(findings).toEqual([]);
  });

  it("passes checkInterfaces with no MCP problem", async () => {
    const { server } = setup();
    const { problems } = checkInterfaces(
      registry,
      { mcp: server.surface() },
      { mcpToolList: checkMcpToolList },
    );
    expect(problems.filter((problem) => problem.caller === "mcp")).toEqual([]);
  });

  it("caches schema conversions and serves immutable tool entries", async () => {
    let inputCalls = 0;
    let outputCalls = 0;
    const rawInput = {
      type: "object",
      properties: { id: { type: "string", description: "Id." }, ["__proto__"]: { type: "string" } },
    };
    const rawOutput = { type: "object", properties: { ok: { type: "boolean" } } };
    const input = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: (value: unknown) => ({ value: value as { id: string } }),
        jsonSchema: {
          input: () => {
            inputCalls += 1;
            return rawInput;
          },
          output: () => rawInput,
        },
      },
    };
    const output = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: (value: unknown) => ({ value: value as { ok: boolean } }),
        jsonSchema: {
          input: () => rawOutput,
          output: () => {
            outputCalls += 1;
            return rawOutput;
          },
        },
      },
    };
    const op = defineOperation()({
      name: "items.get",
      kind: "read",
      description: "Gets an item.",
      input,
      output,
      run: () => ({ ok: true }),
      mcp: { tool: "get_item", title: "Get item" },
    });
    const reg = createRegistry([op], { name: "items", version: "1.0.0", callers: ["mcp"] });
    const server = createMcpServer(reg, { context: () => ({ app: undefined }) });

    const first = await listTools(server);
    const second = await listTools(server);
    const other = createMcpServer(reg, { context: () => ({ app: undefined }) });
    const [shared] = await listTools(other);
    const surfaces = [server.surface(), other.surface()];

    expect(first[0]?.inputSchema.properties).toStrictEqual(rawInput.properties);
    expect(inputCalls).toBe(1);
    expect(outputCalls).toBe(1);
    expect(first[0]).toBe(second[0]);
    expect(first[0]?.annotations).toEqual({ title: "Get item", readOnlyHint: true });
    expect(first[0]?.outputSchema?.oneOf).toHaveLength(2);
    expect(unfrozenPaths(first[0])).toEqual([]);
    expect(unfrozenPaths(shared)).toEqual([]);
    expect(shared?.inputSchema).toBe(first[0]?.inputSchema);
    expect(shared?.outputSchema).toBe(first[0]?.outputSchema);
    for (const [entry] of surfaces) {
      expect(entry?.tool).toBeDefined();
      expect(unfrozenPaths(entry?.tool)).toEqual([]);
    }
    // Caching clones before freezing so caller-owned schema objects stay untouched.
    expect(Object.isFrozen(rawInput)).toBe(false);
    expect(Object.isFrozen(rawOutput)).toBe(false);
  });
});

describe("tools/call", () => {
  it("runs a read and returns the output as text and the Result as structured content", async () => {
    const { server } = setup();
    const result = await call(server, "find_flags", { query: "dark" });
    const flags = [{ environment: "production", flag: "dark-mode", state: "off" }];
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toEqual({ flags });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      operation: "flags.find",
      changed: "no",
      output: { flags },
    });
  });

  it("honours HTTP cancellation when the host supplies a signal", async () => {
    const { server, app } = setup({ signal: new AbortController().signal });
    const response = await server.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "set_flag", arguments: staging },
      },
      new Request(URL_, { signal: AbortSignal.abort() }),
    );
    expect(response).toMatchObject({
      result: {
        structuredContent: { changed: "no", failure: { code: "WHOCALLS_CANCELLED" } },
      },
    });
    expect(app.store.notices).toEqual([]);
  });

  it("runs a write through the registry and says what changed", async () => {
    const { app, server } = setup();
    const result = await call(server, "set_flag", staging);
    expect(result.content).toEqual([{ type: "text", text: "checkout is now off in staging." }]);
    expect(result.structuredContent).toMatchObject({ ok: true, changed: "yes" });
    expect(app.store.notices).toEqual(["checkout is off in staging."]);
    const again = await call(server, "set_flag", staging);
    expect(again.structuredContent).toMatchObject({
      changed: "no",
      message: "checkout was already off.",
    });
  });

  it("returns a handler's failure as a tool error, whatever its HTTP status", async () => {
    const { server } = setup();
    const result = await call(server, "set_flag", { ...staging, flag: "nope", state: "on" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(
      'FLAG_NOT_FOUND: There is no flag "nope" in staging.\nfix: Find the flag\'s name with flags.find.\nchanged: no',
    );
  });

  it("returns invalid input as a tool error the model can correct", async () => {
    const { server } = setup();
    const result = await call(server, "set_flag", { environment: "dev" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(
      /^WHOCALLS_INVALID_INPUT: flags\.set rejected its input/,
    );
    expect(result.content[0]?.text).toMatch(/\nfix: Correct each field .*\nchanged: no$/);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      failure: {
        code: "WHOCALLS_INVALID_INPUT",
        issues: [{ path: "environment" }, { path: "flag" }, { path: "state" }],
      },
    });
  });

  it("answers an unknown, via or excluded tool name with -32602", async () => {
    const { server } = setup();
    for (const name of ["post_notice", "notices.post", "clear_cache", "nope"]) {
      expect(errorOf(await rpc(server, "tools/call", { name }))).toEqual({
        code: -32602,
        message: `Unknown tool: ${name}`,
      });
    }
  });

  it("refuses a write in read-only mode and when allow refuses", async () => {
    const readOnly = setup({ readOnly: true });
    const refused = await call(readOnly.server, "set_flag", staging);
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: { failure: { code: "WHOCALLS_READ_ONLY" } },
    });
    expect(readOnly.app.store.flags[0]?.state).toBe("on");
    const viewer = setup({ app: createApp("viewer") });
    const denied = await call(viewer.server, "set_flag", staging);
    expect(denied.content[0]?.text).toMatch(
      /^WHOCALLS_NOT_ALLOWED: .*\nfix: It needs the operator role\.\nchanged: no$/,
    );
  });
});

describe("approval", () => {
  const urlPattern = /^https:\/\/flags\.example\/approve\?operation=flags\.set&input=[0-9a-f]{64}$/;

  it("returns the approval URL in a tool error when the client has no URL elicitation", async () => {
    const { app, server } = setup();
    const result = await call(server, "set_flag", production);
    expect(result.isError).toBe(true);
    const failure = (result.structuredContent as { failure: { approvalUrl: string } }).failure;
    expect(failure.approvalUrl).toMatch(urlPattern);
    expect(result.content[0]?.text).toContain(failure.approvalUrl);
    expect(app.store.flags[1]?.state).toBe("on");
  });

  it("takes no approval from the tool input", async () => {
    const { app, server } = setup();
    for (const flag of ["confirm", "approved", "confirmedByPerson", "force"]) {
      const result = await call(server, "set_flag", { ...production, [flag]: true });
      expect(result.structuredContent).toMatchObject({
        failure: { code: "WHOCALLS_APPROVAL_REQUIRED" },
      });
    }
    expect(app.store.flags[1]?.state).toBe("on");
  });

  it("asks for URL elicitation with input_required in 2026-07-28, then runs once granted", async () => {
    const { app, server } = setup();
    const elicitation = { elicitation: { url: {} } };
    const first = resultOf(
      (await modern(server, "tools/call", { name: "set_flag", arguments: production }, elicitation))
        .body,
    );
    expect(first).toMatchObject({
      resultType: "input_required",
      inputRequests: {
        approval: {
          method: "elicitation/create",
          params: { mode: "url", message: "flags.set needs a person's approval for this input." },
        },
      },
    });
    const url = (first as { inputRequests: { approval: { params: { url: string } } } })
      .inputRequests.approval.params.url;
    expect(url).toMatch(urlPattern);

    const retry = {
      name: "set_flag",
      arguments: production,
      inputResponses: { approval: { action: "accept" } },
    };
    const unapproved = resultOf((await modern(server, "tools/call", retry, elicitation)).body);
    expect(unapproved).toMatchObject({ resultType: "complete", isError: true });

    app.grants.add(grantKey("flags.set", new URL(url).searchParams.get("input")!, undefined));
    const done = resultOf((await modern(server, "tools/call", retry, elicitation)).body);
    expect(done).toMatchObject({
      resultType: "complete",
      structuredContent: { ok: true, changed: "yes" },
    });
    expect(app.store.flags[1]?.state).toBe("off");
  });
});

describe("catalog tools", () => {
  it("searches, describes and runs a catalog read", async () => {
    const { server } = setup();
    const search = await call(server, "search_operations", { query: "export" });
    expect(search.structuredContent).toEqual({
      operations: [
        {
          name: "flags.export",
          kind: "read",
          summary: "Exports every flag of an environment as CSV, for audits and spreadsheets.",
        },
      ],
    });
    expect((await call(server, "search_operations")).structuredContent).toMatchObject({
      operations: [{ name: "flags.export" }],
    });
    const described = await call(server, "describe_operation", { name: "flags.export" });
    expect(described.structuredContent).toMatchObject({
      name: "flags.export",
      kind: "read",
      inputSchema: { type: "object", required: ["environment"] },
    });
    const run = await call(server, "run_read_operation", {
      name: "flags.export",
      input: { environment: "production" },
    });
    expect(run.content[0]?.text).toBe(JSON.stringify({ csv: "checkout,on\ndark-mode,off" }));
  });

  it("runs only catalog operations, and refuses tools and via operations by name", async () => {
    const { app, server } = setup();
    for (const name of ["flags.set", "notices.post", "cache.clear", "flags.nope"]) {
      const result = await call(server, "run_read_operation", { name, input: staging });
      expect(result.structuredContent).toMatchObject({
        operation: name,
        failure: { code: "WHOCALLS_NOT_IN_CATALOG" },
      });
      const described = await call(server, "describe_operation", { name });
      expect(described.isError).toBe(true);
    }
    expect(app.store.flags[0]?.state).toBe("on");
    expect(app.store.notices).toEqual([]);
  });

  it("checks the catalog tools' own arguments", async () => {
    const { server } = setup();
    const result = await call(server, "run_read_operation", {
      name: "flags.export",
      input: "production",
    });
    expect(result.structuredContent).toMatchObject({
      operation: "flags.export",
      failure: {
        code: "WHOCALLS_INVALID_INPUT",
        issues: [{ path: "input", message: "expected an object" }],
      },
    });
    expect((await call(server, "describe_operation", {})).isError).toBe(true);
  });

  describe("with a catalog write", () => {
    const operation = defineOperation<App>();
    const archive = operation({
      name: "flags.archive",
      kind: "destructive",
      description: "Archives a flag in every environment.",
      input: toStandardJsonSchema(
        v.object({ flag: v.pipe(v.string(), v.description("The flag name.")) }),
      ),
      run: (input, ctx) => {
        ctx.app.store.flags = ctx.app.store.flags.filter((flag) => flag.flag !== input.flag);
        return { archived: input.flag };
      },
      report: (output) => `Archived ${output.archived}.`,
      mcp: { catalog: true },
    });
    const flags = createRegistry([...operations, archive], registry.options);

    it("adds run_write_operation, destructive when a catalog write is", async () => {
      const { server } = setup({}, flags);
      const tools = await listTools(server);
      expect(tools.at(-1)).toMatchObject({
        name: "run_write_operation",
        description: expect.stringContaining("flags.archive"),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      });
      const { problems } = checkInterfaces(flags, { mcp: server.surface() });
      expect(problems.filter((problem) => problem.caller === "mcp")).toEqual([]);
      expect(await toolNames(setup({ readOnly: true }, flags).server)).not.toContain(
        "run_write_operation",
      );
    });

    it("refuses a write through run_read_operation and runs it through run_write_operation", async () => {
      const { app, server } = setup({}, flags);
      const read = await call(server, "run_read_operation", {
        name: "flags.archive",
        input: { flag: "checkout" },
      });
      expect(read.structuredContent).toMatchObject({ failure: { code: "WHOCALLS_READ_ONLY" } });
      expect(app.store.flags).toHaveLength(3);
      const write = await call(server, "run_write_operation", {
        name: "flags.archive",
        input: { flag: "checkout" },
      });
      expect(write.content[0]?.text).toBe("Archived checkout.");
      expect(app.store.flags).toHaveLength(1);
    });
  });
});

describe("JSON-RPC errors", () => {
  it("answers parse errors, batches and invalid requests over fetch", async () => {
    const { server } = setup();
    const parse = await post(server, "{not json");
    expect(parse.status).toBe(400);
    expect(await parse.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error: the body is not JSON." },
    });
    const batch = await post(server, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect(errorOf((await batch.json()) as JsonRpcResponse).code).toBe(-32600);
    expect(errorOf((await server.handle({ id: 1, method: "ping" }))!).code).toBe(-32600);
    expect(errorOf((await server.handle({ jsonrpc: "2.0", id: null, method: "ping" }))!).code).toBe(
      -32600,
    );
  });

  it("answers unknown methods and bad params", async () => {
    const { server } = setup();
    expect(errorOf(await rpc(server, "resources/list"))).toEqual({
      code: -32601,
      message: "Method not found: resources/list",
    });
    expect(errorOf(await rpc(server, "tools/call", {})).code).toBe(-32602);
    expect(
      errorOf(await rpc(server, "tools/call", { name: "find_flags", arguments: [] })).code,
    ).toBe(-32602);
    expect(errorOf(await rpc(server, "initialize", {})).code).toBe(-32602);
    expect(
      errorOf((await server.handle({ jsonrpc: "2.0", id: 1, method: "ping", params: 3 }))!).code,
    ).toBe(-32602);
  });

  it("applies the 2026-07-28 HTTP rules: headers, versions, capabilities and status codes", async () => {
    const { server } = setup();
    const body = (method: string, meta: Record<string, unknown>) => ({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { name: "find_flags", _meta: meta },
    });
    const meta = { [VERSION_KEY]: MODERN, [CAPABILITIES_KEY]: {} };

    const noMethod = await post(server, body("tools/list", meta), {
      "mcp-protocol-version": MODERN,
    });
    expect(noMethod.status).toBe(400);
    expect(errorOf((await noMethod.json()) as JsonRpcResponse).code).toBe(-32020);
    const wrongName = await post(server, body("tools/call", meta), {
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/call",
      "mcp-name": "set_flag",
    });
    expect(errorOf((await wrongName.json()) as JsonRpcResponse)).toEqual({
      code: -32020,
      message:
        "Header mismatch: Mcp-Name header value 'set_flag' does not match body value 'find_flags'",
    });

    const old = await post(server, body("tools/list", { ...meta, [VERSION_KEY]: "1900-01-01" }), {
      "mcp-protocol-version": "1900-01-01",
    });
    expect(old.status).toBe(400);
    expect(errorOf((await old.json()) as JsonRpcResponse)).toEqual({
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: [MODERN, "2025-11-25", "2025-06-18"], requested: "1900-01-01" },
    });
    const legacyHeader = await post(
      server,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { "mcp-protocol-version": "2024-11-05" },
    );
    expect(legacyHeader.status).toBe(400);

    const noCapabilities = await post(server, body("tools/list", { [VERSION_KEY]: MODERN }), {
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/list",
    });
    expect(noCapabilities.status).toBe(400);
    expect(errorOf((await noCapabilities.json()) as JsonRpcResponse).code).toBe(-32602);

    for (const method of ["ping", "initialize"]) {
      const { status, body: response } = await modern(server, method);
      expect(status).toBe(404);
      expect(errorOf(response).code).toBe(-32601);
    }
  });
});

describe("the body limit of fetch", () => {
  const MIB = 1024 * 1024;
  const CHUNK = 64 * 1024;
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":""}}';
  const pingOf = (bytes: number) => ping.replace('""', `"${"x".repeat(bytes - ping.length)}"`);

  /** Sends `text` in chunks nobody pulls ahead of the server, and counts what the server took. */
  async function stream(server: McpServer, text: string, headers: Record<string, string> = {}) {
    const bytes = new TextEncoder().encode(text);
    const seen = { read: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (seen.read === bytes.length) return controller.close();
          const chunk = bytes.subarray(seen.read, seen.read + CHUNK);
          seen.read += chunk.length;
          controller.enqueue(chunk);
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = await server.fetch(
      new Request(URL_, { method: "POST", headers, body, duplex: "half" } as RequestInit),
    );
    return {
      ...seen,
      status: response.status,
      body: (await response.json()) as JsonRpcResponse,
    };
  }

  const limited = (maxBytes?: number, flags: Registry<App> = registry) =>
    createMcpServer(flags, { context: () => ({ app: createApp() }), maxBytes });

  it("answers a body of exactly 4 MiB and refuses one byte more", async () => {
    const fits = await stream(limited(), pingOf(4 * MIB));
    expect(fits).toMatchObject({ status: 200, read: 4 * MIB, cancelled: false });
    expect(resultOf(fits.body)).toEqual({});
    const over = await stream(limited(), pingOf(4 * MIB + 1));
    expect(over.status).toBe(413);
    expect(over.body).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message:
          "Invalid Request: the body is larger than 4194304 bytes. Send a smaller input. Only the server's owner can raise this limit, with the maxBytes option of createMcpServer.",
      },
    });
  });

  it.each([
    ["no content-length", {}],
    ["a content-length that is too small", { "content-length": "10" }],
  ])("stops one chunk past the limit with %s", async (_, headers) => {
    const { status, read, cancelled } = await stream(limited(), pingOf(16 * MIB), headers);
    expect({ status, read, cancelled }).toEqual({
      status: 413,
      read: 4 * MIB + CHUNK,
      cancelled: true,
    });
  });

  it("answers 413 before the host reads its clone of the request", async () => {
    const request = new Request(URL_, { method: "POST", body: ping });
    const copy = request.clone();
    const response = await limited(1).fetch(request);
    expect(response.status).toBe(413);
    expect(await copy.text()).toBe(ping);
  });

  it("keeps the size error when cancelling the body fails", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(ping)),
      cancel() {
        throw new Error("connection reset");
      },
    });
    const response = await limited(1).fetch(
      new Request(URL_, { method: "POST", body, duplex: "half" } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(errorOf((await response.json()) as JsonRpcResponse).code).toBe(-32600);
  });

  it("reads nothing when content-length is past the limit", async () => {
    const headers = { "content-length": String(16 * MIB) };
    expect(await stream(limited(), pingOf(16 * MIB), headers)).toMatchObject({
      status: 413,
      read: 0,
    });
  });

  it("takes the host's maxBytes over the default", async () => {
    expect((await stream(limited(5 * MIB), pingOf(5 * MIB))).status).toBe(200);
    expect((await stream(limited(100), pingOf(101))).status).toBe(413);
  });

  /** One operation whose HTTP route takes `maxBytes`, reached over MCP as `mcp` says. */
  const filesWith = (
    maxBytes: number,
    mcp: { tool: string; title: string } | { catalog: true } | { via: string },
  ) => {
    const upload = defineOperation<App>()({
      name: "files.upload",
      kind: "read",
      description: "Read a file.",
      input: toStandardJsonSchema(v.object({ file: v.string() })),
      http: { maxBytes },
      mcp,
      run: ({ file }) => file.length,
    });
    const open = defineOperation<App>()({
      name: "files.open",
      kind: "read",
      description: "Open a file.",
      input: toStandardJsonSchema(v.object({})),
      mcp: { tool: "open_file", title: "Open a file" },
      run: () => "",
    });
    return createRegistry([upload, open], {
      name: "files",
      version: "1.0.0",
      callers: ["mcp", "http"],
    });
  };
  const direct = { tool: "upload_file", title: "Upload a file" };

  it("takes an input that fills a larger http.maxBytes, as a tool and from the catalog", async () => {
    const input = { file: "x".repeat(5 * MIB - '{"file":""}'.length) };
    const callOf = (name: string, args: unknown) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
    const tool = await stream(
      limited(undefined, filesWith(5 * MIB, direct)),
      callOf("upload_file", input),
    );
    const catalog = await stream(
      limited(undefined, filesWith(5 * MIB, { catalog: true })),
      callOf("run_read_operation", { name: "files.upload", input }),
    );
    const handler = createHttpHandler(filesWith(5 * MIB, direct), {
      context: () => ({ app: createApp() }),
    });
    const baseUrl = "http://flags.test/operations";
    const fetch: typeof globalThis.fetch = (url, init) => handler.fetch(new Request(url, init));
    const remote = createRemoteRegistry<App>({
      manifest: await fetchManifest({ baseUrl, fetch }),
      baseUrl,
      fetch,
      callers: ["mcp"],
    });
    const forwarded = await stream(limited(undefined, remote), callOf("upload_file", input));
    expect(forwarded.status).toBe(200);
    for (const { body } of [tool, catalog, forwarded]) {
      expect(resultOf(body).structuredContent).toMatchObject({
        ok: true,
        output: input.file.length,
      });
    }
  });

  it.each([
    ["a larger http.maxBytes plus 64 KiB", 5 * MIB, direct, undefined, 5 * MIB + CHUNK],
    ["4 MiB with a smaller http.maxBytes", 1024, direct, undefined, 4 * MIB],
    [
      "4 MiB when MCP reaches the operation only through another",
      5 * MIB,
      { via: "files.open" },
      undefined,
      4 * MIB,
    ],
    ["the host's maxBytes over a larger http.maxBytes", 5 * MIB, direct, MIB, MIB],
  ])("limits to %s", async (_, httpBytes, mcp, maxBytes, limit) => {
    const server = limited(maxBytes, filesWith(httpBytes, mcp));
    expect((await stream(server, pingOf(limit))).status).toBe(200);
    expect((await stream(server, pingOf(limit + 1))).status).toBe(413);
  });

  it("answers a body that breaks off midway with a parse error", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(ping.slice(0, 20))),
      pull: (controller) => controller.error(new Error("connection reset")),
    });
    const response = await limited().fetch(
      new Request(URL_, { method: "POST", body, duplex: "half" } as RequestInit),
    );
    expect(response.status).toBe(400);
    expect(errorOf((await response.json()) as JsonRpcResponse).code).toBe(-32700);
  });
});

describe("stdio", () => {
  function streams(chunks: string[]) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let written = "";
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const output = new WritableStream<Uint8Array>({
      write(chunk) {
        written += decoder.decode(chunk, { stream: true });
      },
    });
    const responses = () => {
      expect(written.endsWith("\n")).toBe(true);
      return written
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as JsonRpcResponse)
        .sort((a, b) => String(a.id ?? "").localeCompare(String(b.id ?? "")));
    };
    return { io: { input, output }, responses };
  }

  const line = (message: unknown) => `${JSON.stringify(message)}\n`;

  it("reads newline-delimited messages split across chunks and answers each on one line", async () => {
    const { server } = setup();
    const initialize = line({
      jsonrpc: "2.0",
      id: "a",
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {} },
    });
    const list = line({ jsonrpc: "2.0", id: "b", method: "tools/list" });
    const { io, responses } = streams([
      initialize +
        line({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        list.slice(0, 10),
      `${list.slice(10)}\n{oops\n`,
      JSON.stringify({ jsonrpc: "2.0", id: "c", method: "ping" }),
    ]);
    await server.stdio(io);
    const [parse, a, b, c] = responses();
    expect(parse).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error: the line is not JSON." },
    });
    expect(resultOf(a!).protocolVersion).toBe("2025-06-18");
    expect((resultOf(b!).tools as unknown[]).length).toBe(5);
    expect(c).toEqual({ jsonrpc: "2.0", id: "c", result: {} });
  });

  it("asks a 2025-11-25 client that declared URL elicitation with -32042", async () => {
    const { app, server } = setup();
    const { io, responses } = streams([
      line({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { url: {} } } },
      }) +
        line({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "set_flag", arguments: production },
        }),
    ]);
    await server.stdio(io);
    const error = errorOf(responses()[1]!);
    expect(error).toMatchObject({
      code: -32042,
      data: {
        elicitations: [
          {
            mode: "url",
            elicitationId: expect.any(String),
            url: expect.stringMatching(/^https:\/\/flags\.example\/approve/),
          },
        ],
      },
    });
    expect(app.store.flags[1]?.state).toBe("on");
  });

  it("falls back to the tool error for a 2025-06-18 client, which has no URL elicitation", async () => {
    const { server } = setup();
    const { io, responses } = streams([
      line({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: { elicitation: { url: {} } } },
      }) +
        line({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "set_flag", arguments: production },
        }),
    ]);
    await server.stdio(io);
    expect(resultOf(responses()[1]!)).toMatchObject({ isError: true });
  });
});

describe("cancelling on stdio", () => {
  /** A client that stays connected, and a `wait` tool whose calls the test ends one by one. */
  function connect(
    host: () => Partial<HostContext<null>> = () => ({}),
    gates: Pick<RegistryOptions<null>, "allow" | "approval"> = {},
  ) {
    const calls = new Map<string, { signal: AbortSignal; finish(): void }>();
    const wait = defineOperation<null>()({
      name: "job.wait",
      kind: "write",
      summary: "Wait.",
      description: "Waits until the test ends it.",
      input: toStandardJsonSchema(v.object({ call: v.string() })),
      mcp: { tool: "wait", title: "Wait" },
      approval: gates.approval ? "person" : undefined,
      longRunning: true,
      report: () => "Waited.",
      run: ({ call }, { signal }) =>
        new Promise<string>((resolve) => {
          calls.set(call, { signal, finish: () => resolve(call) });
        }),
    });
    const server = createMcpServer(
      createRegistry([wait], { name: "jobs", version: "1.0.0", callers: ["mcp"], ...gates }),
      { context: async () => ({ app: null, ...host() }) },
    );
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const writer = input.writable.getWriter();
    const answered: JsonRpcResponse[] = [];
    const output = new WritableStream<Uint8Array>({
      write(chunk) {
        answered.push(JSON.parse(new TextDecoder().decode(chunk)) as JsonRpcResponse);
      },
    });
    const closed = server.stdio({ input: input.readable, output });
    const send = (...messages: Record<string, unknown>[]) =>
      writer.write(
        new TextEncoder().encode(
          messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""),
        ),
      );
    const signal = (name: string) => calls.get(name)!.signal;
    return {
      answered,
      calls,
      send,
      signal,
      /** Starts a call and returns once its handler runs. */
      async start(id: unknown, name: string, params: Record<string, unknown> = {}) {
        await send(request(id, name, params));
        await vi.waitFor(() => expect(calls.has(name)).toBe(true));
      },
      /** Returns once the server has read everything sent before it. */
      async settle() {
        await send({ id: "settle", method: "ping" });
        // Answers come in any order, so the ping's is not always the last.
        const pong = () => answered.findIndex(({ id }) => id === "settle");
        await vi.waitFor(() => expect(pong()).not.toBe(-1));
        answered.splice(pong(), 1);
      },
      async end() {
        await writer.close();
        await closed;
      },
    };
  }

  const request = (id: unknown, call: string, params: Record<string, unknown> = {}) => ({
    id,
    method: "tools/call",
    params: { name: "wait", arguments: { call }, ...params },
  });
  const cancel = (requestId: unknown) => ({
    method: "notifications/cancelled",
    params: { requestId, reason: "The person pressed Escape" },
  });

  it.each([
    ["an initialize revision", {}],
    [MODERN, { _meta: { [VERSION_KEY]: MODERN, [CAPABILITIES_KEY]: {} } }],
  ])("aborts only the named call and never answers it, in %s", async (_, params) => {
    const client = connect();
    await client.start(1, "number", params);
    await client.start("1", "string", params);
    await client.send(cancel(1));
    await client.settle();
    expect(client.signal("number").aborted).toBe(true);
    expect(client.signal("number").reason).toMatchObject({ name: "AbortError" });
    expect(client.signal("string").aborted).toBe(false);
    // Both handlers ignore the signal and finish; only the call nobody cancelled is answered.
    client.calls.get("number")!.finish();
    client.calls.get("string")!.finish();
    await client.end();
    expect(client.answered.map(({ id }) => id)).toEqual(["1"]);
  });

  it("joins the cancel with the signal the host returns", async () => {
    const host = new AbortController();
    const client = connect(() => ({ signal: host.signal }));
    await client.start(1, "cancelled");
    await client.start(2, "stopped");
    await client.send(cancel(1));
    await client.settle();
    expect(client.signal("cancelled").aborted).toBe(true);
    expect(client.signal("stopped").aborted).toBe(false);
    host.abort();
    expect(client.signal("stopped").aborted).toBe(true);
    client.calls.get("cancelled")!.finish();
    client.calls.get("stopped")!.finish();
    await client.end();
    // The host stopped the second call, not the client, so the client still hears about it.
    expect(client.answered.map(({ id }) => id)).toEqual([2]);
  });

  it("lets go of an answered call while the host's signal lives on", async () => {
    const host = new AbortController();
    const client = connect(() => ({ signal: host.signal }));
    await client.start(1, "done");
    const left = vi.fn();
    client.signal("done").addEventListener("abort", left);
    client.calls.get("done")!.finish();
    await vi.waitFor(() => expect(client.answered).toHaveLength(1));
    host.abort();
    expect(left).not.toHaveBeenCalled();
    await client.end();
  });

  it("never starts a call cancelled while the host loads its context", async () => {
    const client = connect();
    await client.send(request(1, "early"), cancel(1), request(2, "next"));
    await vi.waitFor(() => expect(client.calls.has("next")).toBe(true));
    expect(client.calls.has("early")).toBe(false);
    client.calls.get("next")!.finish();
    await client.end();
    expect(client.answered.map(({ id }) => id)).toEqual([2]);
  });

  it.each(["allow", "approval"])("never starts a write cancelled during %s", async (step) => {
    const reached = vi.fn();
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const hold = async (): Promise<true> => {
      reached();
      await gate;
      return true;
    };
    const client = connect(undefined, {
      allow: step === "allow" ? hold : () => true,
      approval: { check: step === "approval" ? hold : () => true },
    });
    await client.send(request(1, "gated"));
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    await client.send(cancel(1));
    await client.settle();
    open();
    // A call that wrongly started would wait for the test, so give it the time to start.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.calls.has("gated")).toBe(false);
    await client.end();
    expect(client.answered).toEqual([]);
  });

  it("keeps the invalid request error when a cancellation also has a null id", async () => {
    const client = connect();
    await client.send({ id: null, method: "ping" }, cancel(null));
    await client.end();
    expect(client.answered).toMatchObject([{ id: null, error: { code: -32600 } }]);
  });

  it("ignores ids that are unknown, malformed or finished, and a cancelled initialize", async () => {
    const client = connect();
    await client.start(1, "first");
    await client.send(
      cancel(9),
      cancel("1"),
      cancel(null),
      cancel([1]),
      { method: "notifications/cancelled" },
      { method: "notifications/cancelled", params: [1] },
      { id: 8, method: "notifications/cancelled", params: { requestId: 1 } },
      { id: 7, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } },
      cancel(7),
    );
    await client.settle();
    expect(client.signal("first").aborted).toBe(false);
    client.calls.get("first")!.finish();
    await vi.waitFor(() =>
      expect(client.answered.map(({ id }) => id).sort((a, b) => Number(a) - Number(b))).toEqual([
        1, 7, 8,
      ]),
    );
    await client.send(cancel(1));
    await client.settle();
    expect(client.signal("first").aborted).toBe(false);
    await client.end();
  });

  it("cancels the running call of a reused id, and neither while two share it", async () => {
    const client = connect();
    await client.start(1, "first");
    await client.start(1, "second");
    await client.send(cancel(1));
    await client.settle();
    expect(client.signal("first").aborted).toBe(false);
    expect(client.signal("second").aborted).toBe(false);
    client.calls.get("first")!.finish();
    await vi.waitFor(() => expect(client.answered).toHaveLength(1));
    await client.send(cancel(1));
    await client.settle();
    expect(client.signal("first").aborted).toBe(false);
    expect(client.signal("second").aborted).toBe(true);
    client.calls.get("second")!.finish();
    await client.end();
    expect(client.answered).toHaveLength(1);
  });

  it("lets running calls finish and answer when the input ends", async () => {
    const client = connect();
    await client.start(1, "last");
    const ended = client.end();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(client.signal("last").aborted).toBe(false);
    client.calls.get("last")!.finish();
    await ended;
    expect(client.answered.map(({ id }) => id)).toEqual([1]);
  });
});

describe("what the host may not decide", () => {
  it("drops confirmedByPerson from the host context", async () => {
    const { app, server } = setup({
      user: { id: "u1" },
      confirmedByPerson: true,
    } as Partial<HostContext<App>>);
    const result = await call(server, "set_flag", production);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      failure: { code: "WHOCALLS_APPROVAL_REQUIRED" },
    });
    expect(app.store.flags[1]?.state).toBe("on");
  });

  it("answers a throwing context or allow with a WHOCALLS_HOST_FAILED tool error, without the message", async () => {
    const throwing = createMcpServer(registry, {
      context: () => {
        throw new Error("token sk-123");
      },
    });
    const result = await call(throwing, "find_flags");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      operation: "flags.find",
      changed: "no",
      failure: { code: "WHOCALLS_HOST_FAILED" },
    });
    expect(JSON.stringify(result)).not.toContain("sk-123");

    const denying = createRegistry(operations, {
      ...registry.options,
      allow: () => {
        throw new Error("token sk-123");
      },
    });
    const app = createApp();
    const allowThrows = createMcpServer(denying, { context: () => ({ app }) });
    const refused = await call(allowThrows, "set_flag", staging);
    expect(refused.structuredContent).toMatchObject({ failure: { code: "WHOCALLS_HOST_FAILED" } });
    expect(app.store.flags[0]?.state).toBe("on");
  });
});

describe("hints and caching", () => {
  const operation = defineOperation<App>();
  const noteInput = toStandardJsonSchema(
    v.object({ text: v.pipe(v.string(), v.description("The note text.")) }),
  );
  const addNote = operation({
    name: "notes.add",
    kind: "write",
    additive: true,
    description: "Adds a note to the flag log. It never edits or removes a note.",
    input: noteInput,
    run: (input, ctx) => {
      ctx.app.store.notices.push(input.text);
      return { added: input.text };
    },
    report: (output) => `Added "${output.added}".`,
    mcp: { tool: "add_note", title: "Add a note" },
  });
  const pinNote = operation({
    name: "notes.pin",
    kind: "write",
    additive: true,
    description: "Pins a new note to the top of the flag log.",
    input: noteInput,
    run: (input) => ({ pinned: input.text }),
    report: (output) => `Pinned "${output.pinned}".`,
    mcp: { catalog: true },
  });
  const flags = createRegistry([...operations, addNote, pinNote], registry.options);

  it("serves an additive write as not destructive, and run_write_operation too when every catalog write is", async () => {
    const { server } = setup({}, flags);
    const tools = await listTools(server);
    expect(tools.find((tool) => tool.name === "add_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(tools.find((tool) => tool.name === "run_write_operation")?.annotations).toMatchObject({
      destructiveHint: false,
    });
    const { problems } = checkInterfaces(flags, { mcp: server.surface() });
    expect(problems.filter((problem) => problem.caller === "mcp")).toEqual([]);
  });

  it("says how long a 2026-07-28 tools/list may be cached, and for whom", async () => {
    const { server } = setup();
    const { body } = await modern(server, "tools/list");
    expect(resultOf(body)).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  });

  it("describes a listed catalog operation even when a custom registry cannot load denials", async () => {
    const { server } = setup(
      { app: createApp("operator") },
      {
        ...registry,
        async denied() {
          throw new Error("denials unavailable");
        },
      },
    );
    const result = await call(server, "describe_operation", { name: "flags.export" });
    expect(result.isError).toBeUndefined();
  });

  it("checks only the requested catalog operation in describe_operation", async () => {
    let allowCalls = 0;
    const counted = createRegistry([...operations, addNote, pinNote], {
      ...registry.options,
      allow: (_ctx, op) => {
        allowCalls += 1;
        return op.name === "notes.pin" ? ({ needs: "admin" } as const) : (true as const);
      },
    });
    const app = createApp("operator");
    const server = createMcpServer(counted, { context: () => ({ app, user: { id: "u1" } }) });

    const allowed = await call(server, "describe_operation", { name: "flags.export" });
    expect(allowed.isError).toBeUndefined();
    expect(allowCalls).toBe(1);

    allowCalls = 0;
    const denied = await call(server, "describe_operation", { name: "notes.pin" });
    expect(denied.structuredContent).toMatchObject({
      failure: { code: "WHOCALLS_NOT_ALLOWED", needs: "admin" },
    });
    expect(allowCalls).toBe(1);
  });

  it("checks only the operations a search matches", async () => {
    const checked: string[] = [];
    const counted = createRegistry([...operations, addNote, pinNote], {
      ...registry.options,
      allow: (_ctx, op) => {
        checked.push(op.name);
        if (op.name === "flags.export") throw new Error("permissions unavailable");
        return op.name === "notes.pin" ? { needs: "admin" } : true;
      },
    });
    const app = createApp("operator");
    const server = createMcpServer(counted, { context: () => ({ app, user: { id: "u1" } }) });
    const search = (query: string) => call(server, "search_operations", { query });

    // A match the caller may not use looks the same as no match, and flags.export is never asked.
    const denied = await search("notes PIN");
    expect(denied.structuredContent).toEqual({ operations: [] });
    expect(checked.splice(0)).toEqual(["notes.pin"]);

    expect(await search("nothing-like-this")).toEqual(denied);
    expect(checked).toEqual([]);

    expect((await search("export")).structuredContent).toMatchObject({
      failure: { code: "WHOCALLS_HOST_FAILED" },
    });
  });
});
