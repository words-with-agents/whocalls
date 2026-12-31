// An MCP server over JSON-RPC 2.0, with no SDK. It speaks the stateless revision 2026-07-28
// (`server/discover`, `_meta` on every request) and the two `initialize` revisions before it.
import {
  callContext,
  foreignOrigin,
  freezeJson,
  HostFailure,
  hostStep,
  isRecord,
  jsonSchemaOf,
  outputSchemaOf,
  readBody,
  refusal,
  type HostContext,
} from "./adapter.ts";
import { mcpSurface, type SurfaceEntry } from "./check.ts";
import { CATALOG_TOOLS, mcpOutputSchema, toolHints, type McpTool } from "./interfaces.ts";
import {
  OperationDefinitionError,
  type CallContext,
  type Operation,
  type Result,
} from "./operation.ts";
import { checkRegistryAccess, deniedRegistry, listRegistry, type Registry } from "./registry.ts";

export type { McpTool, McpToolAnnotations } from "./interfaces.ts";
export { toolHints } from "./interfaces.ts";

export interface McpServerOptions<App> {
  instructions?: string;
  /**
   * The call context for an HTTP request, or for stdio, where `request` is undefined. Authentication
   * runs before `fetch`; permissions load here. MCP drops `confirmedByPerson`: a model cannot approve.
   */
  context(request: Request | undefined): HostContext<App> | Promise<HostContext<App>>;
  /** Origins a browser may call `fetch` from besides the server's own. Requests without an `Origin` header pass. */
  origins?: string[];
  /**
   * Largest request body `fetch` reads, in bytes, for every operation, since the tool's name is
   * inside the body. Defaults to 4 MiB, or to the largest `http.maxBytes` of the operations with a
   * tool or in the catalog, plus 64 KiB for the message around the input, when that is more.
   */
  maxBytes?: number;
}

export interface McpStdio {
  input: ReadableStream<Uint8Array>;
  output: WritableStream<Uint8Array>;
}

export type JsonRpcId = string | number;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: Record<string, unknown> }
  | { jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcError };

export interface McpServer {
  /** Streamable HTTP, stateless: one JSON-RPC message per POST, answered with JSON. */
  fetch(request: Request): Promise<Response>;
  /** One JSON-RPC message in, its response out; `undefined` for a notification. */
  handle(message: unknown, request?: Request): Promise<JsonRpcResponse | undefined>;
  /** Serves newline-delimited JSON-RPC until the input ends, on the process's stdin and stdout by default. */
  stdio(io?: McpStdio): Promise<void>;
  /** Every tool the server can list, whatever `allow` and read-only mode hide, for `checkInterfaces`. */
  surface(): SurfaceEntry[];
}

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18"];
const URL_ELICITATION_SINCE = "2025-11-25";
const VERSIONS = [MODERN, ...LEGACY];
const META = {
  version: "io.modelcontextprotocol/protocolVersion",
  capabilities: "io.modelcontextprotocol/clientCapabilities",
  serverInfo: "io.modelcontextprotocol/serverInfo",
};

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;
const URL_ELICITATION_REQUIRED = -32042;

/** What a stdio connection remembers from `initialize`; HTTP and `handle` start each message empty. */
interface Session {
  version?: string;
  urlElicitation?: boolean;
}

/** Where a message came from: its HTTP request, or the signal that cancels a request on stdio. */
interface Source {
  request?: Request;
  cancel?: AbortSignal;
}

/** How a call that needs a person's approval sends the approval URL to the client. */
type ApprovalChannel = "input-required" | "elicitation-error" | "result";

type Outcome = { result: Record<string, unknown> } | { error: JsonRpcError };

export function createMcpServer<App>(
  registry: Registry<App>,
  options: McpServerOptions<App>,
): McpServer {
  // The limit of the official TypeScript SDK, so a client's request that fits there fits here.
  let defaultMaxBytes = 4 * 1024 * 1024;
  /** Tool name to operation. */
  const tools = new Map<string, Operation<App>>();
  /** Prebuilt immutable tool listing entries for operations with their own tool. */
  const toolEntries = new Map<Operation<App>, McpTool>();
  for (const op of registry.operations) {
    if (!op.mcp || "via" in op.mcp) continue;
    // An input its HTTP route takes fits here too, inside its JSON-RPC message.
    if (op.http?.maxBytes !== undefined) {
      defaultMaxBytes = Math.max(defaultMaxBytes, op.http.maxBytes + 64 * 1024);
    }
    // Converted once here too, so an input that is not an object fails at startup, not at tools/list.
    if ("tool" in op.mcp) {
      tools.set(op.mcp.tool, op);
      const tool = buildTool(op, op.mcp);
      // The schemas are cached already frozen, so every server over these operations shares them.
      Object.freeze(tool.annotations);
      toolEntries.set(op, Object.freeze(tool));
    } else {
      inputSchemaOf(op);
    }
  }
  const maxBytes = options.maxBytes ?? defaultMaxBytes;
  const isCatalog = (op: Operation<App>) => Boolean(op.mcp && "catalog" in op.mcp);
  const hasMcpEntry = (op: Operation<App>) => Boolean(op.mcp && !("via" in op.mcp));
  const catalog = registry.operations.filter(isCatalog);
  const catalogByName = new Map<string, Operation<App>>(catalog.map((op) => [op.name, op]));
  const catalogTools = new Set<string>(
    catalog.length === 0
      ? []
      : [
          CATALOG_TOOLS.search,
          CATALOG_TOOLS.describe,
          CATALOG_TOOLS.runRead,
          ...(catalog.some((op) => op.kind !== "read") ? [CATALOG_TOOLS.runWrite] : []),
        ],
  );
  const serverInfo = { name: registry.options.name, version: registry.options.version };

  /**
   * The host's instructions, and the tools and catalog operations this caller does not see with
   * what each needs: a model that finds no tool for a job otherwise cannot tell a missing
   * permission from a missing feature.
   */
  async function instructionsFor(source: Source): Promise<{ instructions?: string }> {
    const deniedEntries = await deniedRegistry(registry, await contextOf(source), hasMcpEntry);
    const denied = deniedEntries.flatMap(({ operation, needs }) => {
      const entry = operation.mcp;
      if (!entry || "via" in entry) return [];
      const name = "tool" in entry ? entry.tool : `${operation.name} (catalog)`;
      return [`- ${name}: needs ${needs}.`];
    });
    const parts = [
      ...(options.instructions === undefined ? [] : [options.instructions]),
      ...(denied.length > 0 ? [`Not listed for this session:\n${denied.join("\n")}`] : []),
    ];
    return parts.length > 0 ? { instructions: parts.join("\n\n") } : {};
  }

  async function contextOf({ request, cancel }: Source): Promise<CallContext<App>> {
    return callContext(await options.context(request), "mcp", cancel ?? request?.signal);
  }

  /** The tools for `listed`, the operations `registry.list` returns, or all of them for the surface. */
  function toolsOf(listed: readonly Operation<App>[], readOnly: boolean): McpTool[] {
    const list: McpTool[] = [];
    let listedCatalog: Operation<App>[] | undefined;
    for (const op of listed) {
      const tool = toolEntries.get(op);
      if (tool) {
        list.push(tool);
      } else if (op.mcp && "catalog" in op.mcp) {
        (listedCatalog ??= []).push(op);
      }
    }
    if (listedCatalog) list.push(...catalogToolList(listedCatalog, readOnly));
    return list;
  }

  function catalogToolList(listed: Operation<App>[], readOnly: boolean): McpTool[] {
    const groups = [...new Set(listed.map((op) => op.name.split(".")[0]))].join(", ");
    const writes = listed.filter((op) => op.kind !== "read");
    const run = (name: string, description: string): McpTool => ({
      name,
      description,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "The operation name, such as flags.export." },
          input: {
            type: "object",
            description: "The operation's input, as describe_operation gives its schema.",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
    });
    const list: McpTool[] = [
      {
        name: CATALOG_TOOLS.search,
        title: "Search operations",
        description: `Searches the ${registry.options.name} operations that have no tool of their own, in these groups: ${groups}. Returns each match's name, kind and summary. Read one with ${CATALOG_TOOLS.describe} before running it.`,
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Words to find in names and summaries. Leave it out to list them all.",
            },
          },
          additionalProperties: false,
        },
        annotations: { title: "Search operations", readOnlyHint: true },
      },
      {
        name: CATALOG_TOOLS.describe,
        title: "Describe an operation",
        description: `Returns what a catalog operation does, when it declines, and the JSON Schema of its input. Find names with ${CATALOG_TOOLS.search}.`,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "The operation name, such as flags.export." },
          },
          required: ["name"],
          additionalProperties: false,
        },
        annotations: { title: "Describe an operation", readOnlyHint: true },
      },
      {
        ...run(
          CATALOG_TOOLS.runRead,
          `Runs a catalog operation that only reads. The call is read-only, so an operation that writes is refused; use ${CATALOG_TOOLS.runWrite} for those.`,
        ),
        title: "Run a read operation",
        annotations: { title: "Run a read operation", readOnlyHint: true },
      },
    ];
    // A write tool in a read-only session, or with no write behind it, is one more tool a model can misuse.
    if (writes.length > 0 && !readOnly) {
      list.push({
        ...run(
          CATALOG_TOOLS.runWrite,
          `Runs a catalog operation that writes: ${writes.map((op) => op.name).join(", ")}. Describe it first; the result says whether anything changed.`,
        ),
        title: "Run a write operation",
        annotations: {
          title: "Run a write operation",
          readOnlyHint: false,
          // The runner adds only when every write behind it does.
          destructiveHint: !writes.every((op) => op.kind === "write" && op.additive === true),
          idempotentHint: false,
        },
      });
    }
    return list;
  }

  async function callTool(
    params: Record<string, unknown>,
    source: Source,
    approval: ApprovalChannel,
  ): Promise<Outcome> {
    const { name, arguments: args = {} } = params;
    if (typeof name !== "string") return invalidParams("tools/call needs params.name, a string.");
    if (!isRecord(args)) return invalidParams("tools/call params.arguments must be an object.");
    const op = tools.get(name);
    if (!op && !catalogTools.has(name)) {
      return { error: { code: INVALID_PARAMS, message: `Unknown tool: ${name}` } };
    }
    const target = op?.name ?? (typeof args.name === "string" ? args.name : "");
    // A throwing context or allow fails the call like any other failure, as on HTTP and the CLI.
    const outcome = await hostStep(target, async () =>
      runTool(name, op, args, await contextOf(source), approval),
    );
    return outcome instanceof HostFailure ? answer(outcome.result, "result") : outcome;
  }

  async function runTool(
    name: string,
    op: Operation<App> | undefined,
    args: Record<string, unknown>,
    ctx: CallContext<App>,
    approval: ApprovalChannel,
  ): Promise<Outcome> {
    if (op) return answer(await registry.call(op.name, args, ctx), approval, op);

    if (name === CATALOG_TOOLS.search) {
      const query = args.query ?? "";
      if (typeof query !== "string") return invalidArgument(name, "", "query", "a string");
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      // Matched before `allow` runs, which may look a permission up for each operation.
      const listed = await listRegistry(registry, ctx, (candidate) => {
        if (!isCatalog(candidate)) return false;
        const text = `${candidate.name} ${candidate.summary}`.toLowerCase();
        return words.every((word) => text.includes(word));
      });
      return data({
        operations: listed.map(({ name: operation, kind, summary }) => ({
          name: operation,
          kind,
          summary,
        })),
      });
    }

    const target = args.name;
    if (typeof target !== "string") return invalidArgument(name, "", "name", "a string");
    const candidate = catalogByName.get(target);
    const verdict = candidate
      ? await checkRegistryAccess(registry, ctx, candidate, isCatalog)
      : undefined;
    const deniedResult = () =>
      verdict && verdict !== true
        ? refusal(target, {
            code: "WHOCALLS_NOT_ALLOWED",
            why: `${target} is a catalog operation this caller may not use.`,
            fix: `It needs ${verdict.needs}.`,
            needs: verdict.needs,
          })
        : notInCatalog(target);
    if (name === CATALOG_TOOLS.describe) {
      if (!candidate || verdict !== true) return answer(deniedResult(), approval);
      const { kind, summary } = candidate;
      return data({
        name: target,
        kind,
        summary,
        description: descriptionOf(candidate),
        inputSchema: inputSchemaOf(candidate),
        ...outputSchema(candidate),
      });
    }

    const input = args.input ?? {};
    if (!isRecord(input)) return invalidArgument(name, target, "input", "an object");
    if (!candidate || verdict !== true) return answer(deniedResult(), approval);
    const readOnly = name === CATALOG_TOOLS.runRead || ctx.readOnly;
    return answer(await registry.call(target, input, { ...ctx, readOnly }), approval, candidate);
  }

  async function respond(
    message: unknown,
    session: Session,
    source: Source,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return failure(null, {
        code: INVALID_REQUEST,
        message: "Invalid Request: expected a JSON-RPC 2.0 request or notification.",
      });
    }
    const { id, method } = message;
    // A notification gets no answer. Only `stdio` acts on one, `notifications/cancelled`.
    if (id === undefined) return undefined;
    if (!isJsonRpcId(id)) {
      return failure(null, {
        code: INVALID_REQUEST,
        message: "Invalid Request: id must be a string or a number.",
      });
    }
    const params = message.params ?? {};
    if (!isRecord(params))
      return failure(id, { code: INVALID_PARAMS, message: "params must be an object." });

    let outcome: Outcome;
    try {
      outcome = await dispatch(method, params, session, source);
    } catch {
      // Only tools/list and the instructions get here: a call turns a throwing host into a failed Result. The
      // message may hold secrets, so the client gets a plain JSON-RPC error.
      outcome = {
        error: { code: INTERNAL_ERROR, message: `Internal error while answering ${method}.` },
      };
    }
    return "error" in outcome
      ? failure(id, outcome.error)
      : { jsonrpc: "2.0", id, result: outcome.result };
  }

  async function dispatch(
    method: string,
    params: Record<string, unknown>,
    session: Session,
    source: Source,
  ): Promise<Outcome> {
    const meta = isRecord(params._meta) ? params._meta : undefined;
    const version = meta?.[META.version];
    if (version !== undefined) {
      if (version !== MODERN) return { error: unsupportedVersion(version) };
      const capabilities = meta?.[META.capabilities];
      if (!isRecord(capabilities)) {
        return invalidParams(
          `A ${MODERN} request carries _meta["${META.capabilities}"], an object.`,
        );
      }
      const complete = (outcome: Outcome): Outcome =>
        "result" in outcome ? { result: { resultType: "complete", ...outcome.result } } : outcome;
      switch (method) {
        case "server/discover":
          return complete({
            result: {
              // Every version this endpoint answers, as -32022 lists them.
              supportedVersions: VERSIONS,
              capabilities: { tools: {} },
              // The instructions say what this caller may not use, and a new deploy may change them.
              ttlMs: 0,
              cacheScope: "private",
              ...(await instructionsFor(source)),
              _meta: { [META.serverInfo]: serverInfo },
            },
          });
        case "tools/list":
          // The list depends on who asks, through allow and read-only mode.
          return complete({
            result: { tools: await toolsFor(source), ttlMs: 0, cacheScope: "private" },
          });
        case "tools/call": {
          const retried = isRecord(params.inputResponses);
          const channel = !retried && hasUrlElicitation(capabilities) ? "input-required" : "result";
          return complete(await callTool(params, source, channel));
        }
      }
      return methodNotFound(method);
    }

    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        if (typeof requested !== "string")
          return invalidParams("initialize needs params.protocolVersion.");
        session.version = LEGACY.includes(requested) ? requested : URL_ELICITATION_SINCE;
        session.urlElicitation =
          isRecord(params.capabilities) && hasUrlElicitation(params.capabilities);
        return {
          result: {
            protocolVersion: session.version,
            capabilities: { tools: {} },
            serverInfo,
            ...(await instructionsFor(source)),
          },
        };
      }
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools: await toolsFor(source) } };
      case "tools/call":
        return callTool(
          params,
          source,
          session.version === URL_ELICITATION_SINCE && session.urlElicitation
            ? "elicitation-error"
            : "result",
        );
    }
    return methodNotFound(method);
  }

  async function toolsFor(source: Source): Promise<McpTool[]> {
    const ctx = await contextOf(source);
    return toolsOf(await registry.list(ctx), ctx.readOnly === true);
  }

  return {
    async fetch(request) {
      const origin = foreignOrigin(request, options.origins);
      if (origin !== undefined) {
        return json(
          403,
          failure(null, {
            code: INVALID_REQUEST,
            message: `Forbidden: origin ${origin} may not call this server.`,
          }),
        );
      }
      // No GET stream and no sessions to DELETE: every answer comes back on its POST.
      if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      let message: unknown;
      try {
        const text = await readBody(request, maxBytes);
        if (text === undefined) {
          return json(
            413,
            failure(null, {
              code: INVALID_REQUEST,
              message: `Invalid Request: the body is larger than ${maxBytes} bytes. Send a smaller input. Only the server's owner can raise this limit, with the maxBytes option of createMcpServer.`,
            }),
          );
        }
        message = JSON.parse(text);
      } catch {
        // The body is the client's to fix; the error says so instead of throwing at the host.
        return json(
          400,
          failure(null, { code: PARSE_ERROR, message: "Parse error: the body is not JSON." }),
        );
      }
      if (Array.isArray(message)) {
        return json(
          400,
          failure(null, {
            code: INVALID_REQUEST,
            message: "Invalid Request: batches are not supported; send one message per request.",
          }),
        );
      }
      const refused = checkHeaders(message, request);
      if (refused) return json(400, failure(null, refused));
      const response = await respond(message, {}, { request });
      if (!response) return new Response(null, { status: 202 });
      return json(statusOf(response, protocolVersionOf(message) !== undefined), response);
    },

    handle: (message, request) => respond(message, {}, { request }),

    async stdio(io) {
      const { input, output } = io ?? (await processStdio());
      const writer = output.getWriter();
      const encoder = new TextEncoder();
      const session: Session = {};
      const pending = new Set<Promise<void>>();
      /** The requests the client can still cancel. */
      const running = new Set<{ id: JsonRpcId; controller: AbortController }>();
      const send = async (response: JsonRpcResponse | undefined) => {
        if (response) await writer.write(encoder.encode(`${JSON.stringify(response)}\n`));
      };
      const cancelRequest = (params: unknown) => {
        if (!isRecord(params)) return;
        const [call, other] = [...running].filter(({ id }) => id === params.requestId);
        // With two running under one id, the client's mistake, either could be the wrong one to stop.
        if (!call || other) return;
        running.delete(call);
        call.controller.abort();
      };
      const serve = async (message: unknown) => {
        // MCP does not let a client cancel `initialize`.
        if (!isRecord(message) || !isJsonRpcId(message.id) || message.method === "initialize") {
          return send(await respond(message, session, {}));
        }
        const call = { id: message.id, controller: new AbortController() };
        const cancel = call.controller.signal;
        running.add(call);
        const response = await respond(message, session, { cancel });
        running.delete(call);
        // MCP wants no response to a cancelled request, even when its handler finished anyway.
        if (!cancel.aborted) await send(response);
      };
      // Requests run side by side, so a slow tool does not hold up the next message.
      const receive = (line: string) => {
        if (!line.trim()) return;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          // A broken line gets its error and the connection keeps going, as JSON-RPC asks.
          message = undefined;
        }
        if (isCancellation(message)) return cancelRequest(message.params);
        const reply =
          message === undefined
            ? send(
                failure(null, { code: PARSE_ERROR, message: "Parse error: the line is not JSON." }),
              )
            : Array.isArray(message)
              ? send(
                  failure(null, {
                    code: INVALID_REQUEST,
                    message: "Invalid Request: batches are not supported.",
                  }),
                )
              : serve(message);
        pending.add(reply);
        void reply.finally(() => pending.delete(reply));
      };
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      for await (const bytes of input) {
        const text = decoder.decode(bytes, { stream: true });
        if (!text) continue;
        let nl = text.indexOf("\n");
        if (nl === -1) {
          chunks.push(text);
          continue;
        }
        if (chunks.length > 0) {
          chunks.push(text.slice(0, nl));
          receive(chunks.join(""));
          chunks.length = 0;
        } else {
          receive(text.slice(0, nl));
        }
        let start = nl + 1;
        for (nl = text.indexOf("\n", start); nl !== -1; nl = text.indexOf("\n", start)) {
          receive(text.slice(start, nl));
          start = nl + 1;
        }
        if (start < text.length) chunks.push(text.slice(start));
      }
      const tail = decoder.decode();
      if (tail) chunks.push(tail);
      if (chunks.length > 0) receive(chunks.join(""));
      await Promise.all(pending);
      await writer.close();
    },

    surface: () => mcpSurface(registry, toolsOf(registry.operations, false)),
  };
}

/**
 * The tool `createMcpServer` lists for `op`, or `undefined` when it has no tool of its own. A
 * hand-written server that serves it passes the check's shape rules.
 */
export function toolOf(op: Operation<never> & { mcp: { tool: string } }): McpTool;
export function toolOf(op: Operation<never>): McpTool | undefined;
export function toolOf(op: Operation<never>): McpTool | undefined {
  if (!op.mcp || !("tool" in op.mcp)) return undefined;
  return buildTool(op, op.mcp);
}

function buildTool(op: Operation<never>, entry: { tool: string; title: string }): McpTool {
  return {
    name: entry.tool,
    title: entry.title,
    description: descriptionOf(op),
    inputSchema: inputSchemaOf(op),
    ...outputSchema(op),
    annotations: { title: entry.title, ...toolHints(op) },
  };
}

// A model that sees no answer for a while calls again, and a second run of a long job costs twice.
function descriptionOf(op: Operation<never>): string {
  return op.longRunning
    ? `${op.description} It can take minutes: wait for its result instead of calling it again.`
    : op.description;
}

/**
 * The tool result for a pipeline result: the text from `mcp.format`, the message or the output,
 * and the `Result` as structured content.
 */
function answer(result: Result, approval: ApprovalChannel, op?: Operation<never>): Outcome {
  if (!result.ok) {
    const url = result.failure.approvalUrl;
    if (result.failure.code === "WHOCALLS_APPROVAL_REQUIRED" && url && approval !== "result") {
      return approval === "input-required"
        ? {
            result: {
              resultType: "input_required",
              inputRequests: {
                approval: {
                  method: "elicitation/create",
                  params: { mode: "url", url, message: result.failure.why },
                },
              },
            },
          }
        : {
            error: {
              code: URL_ELICITATION_REQUIRED,
              message: result.failure.why,
              data: {
                elicitations: [
                  {
                    mode: "url",
                    elicitationId: crypto.randomUUID(),
                    url,
                    message: result.failure.why,
                  },
                ],
              },
            },
          };
    }
  }
  const format = op?.mcp && "format" in op.mcp ? op.mcp.format : undefined;
  const text = result.ok
    ? (format?.(result.output) ?? result.message ?? JSON.stringify(result.output ?? null))
    : failureText(result);
  return {
    result: {
      content: [{ type: "text", text }],
      structuredContent: result,
      ...(result.ok ? {} : { isError: true }),
    },
  };
}

function isJsonRpcId(id: unknown): id is JsonRpcId {
  return typeof id === "string" || typeof id === "number";
}

/** A malformed one matches too, since MCP ignores it; with an `id` it is a request for an unknown method. */
function isCancellation(message: unknown): message is { params?: unknown } {
  return (
    isRecord(message) &&
    message.jsonrpc === "2.0" &&
    message.id === undefined &&
    message.method === "notifications/cancelled"
  );
}

function failureText(result: Extract<Result, { ok: false }>): string {
  const { code, why, fix } = result.failure;
  return [`${code}: ${why}`, ...(fix ? [`fix: ${fix}`] : []), `changed: ${result.changed}`].join(
    "\n",
  );
}

function data(value: Record<string, unknown>): Outcome {
  return {
    result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value },
  };
}

function notInCatalog(name: string): Result {
  return refusal(name, {
    code: "WHOCALLS_NOT_IN_CATALOG",
    why: `${name} is not a catalog operation this caller can use.`,
    fix: `Find catalog operations with ${CATALOG_TOOLS.search}; an operation with its own tool is called through that tool.`,
  });
}

/** `operation` is the catalog operation the call names, or empty when it names none. */
function invalidArgument(tool: string, operation: string, path: string, expected: string): Outcome {
  return answer(
    refusal(operation, {
      code: "WHOCALLS_INVALID_INPUT",
      why: `${tool} rejected its input: ${path}: expected ${expected}.`,
      fix: "Correct each field in `issues` and call again.",
      issues: [{ path, message: `expected ${expected}` }],
    }),
    "result",
  );
}

function invalidParams(message: string): Outcome {
  return { error: { code: INVALID_PARAMS, message } };
}

function methodNotFound(method: string): Outcome {
  return { error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } };
}

function unsupportedVersion(requested: unknown): JsonRpcError {
  return {
    code: UNSUPPORTED_VERSION,
    message: "Unsupported protocol version",
    data: { supported: VERSIONS, requested },
  };
}

function failure(id: JsonRpcId | null, error: JsonRpcError): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error };
}

function hasUrlElicitation(capabilities: Record<string, unknown>): boolean {
  return isRecord(capabilities.elicitation) && isRecord(capabilities.elicitation.url);
}

function protocolVersionOf(message: unknown): unknown {
  if (!isRecord(message) || !isRecord(message.params) || !isRecord(message.params._meta))
    return undefined;
  return message.params._meta[META.version];
}

/** The Streamable HTTP header rules: the headers repeat the body for 2026-07-28, and name a known version before it. */
function checkHeaders(message: unknown, request: Request): JsonRpcError | undefined {
  const header = request.headers.get("mcp-protocol-version");
  const version = protocolVersionOf(message);
  if (version === undefined) {
    return header !== null && !VERSIONS.includes(header) ? unsupportedVersion(header) : undefined;
  }
  // An unsupported version is answered by the dispatcher, with the versions this server speaks.
  if (version !== MODERN || !isRecord(message)) return undefined;
  const params = isRecord(message.params) ? message.params : {};
  const expected: [string, unknown][] = [
    ["MCP-Protocol-Version", version],
    ["Mcp-Method", message.method],
    ...(message.method === "tools/call"
      ? [["Mcp-Name", params.name] satisfies [string, unknown]]
      : []),
  ];
  for (const [name, value] of expected) {
    const sent = request.headers.get(name);
    if (sent !== value) {
      return {
        code: HEADER_MISMATCH,
        message: `Header mismatch: ${name} header value '${sent ?? ""}' does not match body value '${String(value)}'`,
      };
    }
  }
  return undefined;
}

function statusOf(response: JsonRpcResponse, modern: boolean): number {
  if (!("error" in response) || !modern) return 200;
  switch (response.error.code) {
    case METHOD_NOT_FOUND:
      return 404;
    // Our choice: the specification gives no status for -32603, and 500 is what HTTP means by it.
    case INTERNAL_ERROR:
      return 500;
  }
  return 400;
}

function json(status: number, body: JsonRpcResponse): Response {
  return Response.json(body, { status });
}

const mcpOutputSchemas = new WeakMap<
  Record<string, unknown>,
  NonNullable<McpTool["outputSchema"]>
>();

function outputSchema(op: Operation<never>): { outputSchema?: McpTool["outputSchema"] } {
  const output = outputSchemaOf(op);
  if (output === undefined) return {};
  let wrapped = mcpOutputSchemas.get(output);
  if (wrapped === undefined) {
    wrapped = freezeJson(mcpOutputSchema(output));
    mcpOutputSchemas.set(output, wrapped);
  }
  return { outputSchema: wrapped };
}

function inputSchemaOf(op: Operation<never>): McpTool["inputSchema"] {
  const schema = jsonSchemaOf(op);
  if (schema.type !== "object") {
    throw new OperationDefinitionError(
      op.name,
      'an MCP tool takes an object, so its input schema needs type "object".',
    );
  }
  return schema as McpTool["inputSchema"];
}

interface NodeStdioModules {
  "node:stream": typeof import("node:stream");
  "node:process": { default: typeof import("node:process") };
}

// Loaded only when stdio runs without streams; a non-literal specifier keeps node:* out of browser and Worker bundles.
async function processStdio(): Promise<McpStdio> {
  const load = <K extends keyof NodeStdioModules>(specifier: K): Promise<NodeStdioModules[K]> =>
    import(/* @vite-ignore */ specifier);
  const [{ Readable, Writable }, { default: process }] = await Promise.all([
    load("node:stream"),
    load("node:process"),
  ]);
  return { input: Readable.toWeb(process.stdin), output: Writable.toWeb(process.stdout) };
}
