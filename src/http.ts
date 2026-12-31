import {
  CALLER_HEADER,
  callContext,
  foreignOrigin,
  HostFailure,
  hostStep,
  jsonSchemaOf,
  outputSchemaOf,
  READ_ONLY_HEADER,
  refusal,
  type HostContext,
} from "./adapter.ts";
import type { SurfaceEntry } from "./check.ts";
import type { HttpAccess, HttpManifest, HttpManifestOperation } from "./interfaces.ts";
import type { Caller, Failure, Operation, Result } from "./operation.ts";
import { partitionRegistry, type Registry } from "./registry.ts";

export { CALLER_HEADER };

export interface HttpOptions<App> {
  /** Where the routes live. Defaults to `/operations`. */
  base?: string;
  /**
   * The host's context for this request: who is asking, and whether the call is read-only.
   * Authentication runs before `fetch`; permissions load here. `confirmedByPerson` is dropped:
   * approval comes from `approval.check`, never from a request.
   */
  context(request: Request): HostContext<App> | Promise<HostContext<App>>;
  /**
   * Which of the registry's callers this request is, such as `mcp` from a header your gateway signed.
   * With it, the `whocalls-caller` header, which any client can send, is ignored.
   */
  caller?(request: Request): Caller | Promise<Caller>;
  /** Origins a browser may call from besides the handler's own. Requests without an `Origin` header pass. */
  origins?: string[];
  /** Largest request body in bytes. Defaults to 1 MiB. */
  maxBytes?: number;
}

export interface HttpHandler {
  fetch(request: Request): Promise<Response>;
  /** One entry per operation served over HTTP, for `checkInterfaces`. It ignores `allow` and read-only mode. */
  surface(): SurfaceEntry[];
}

const STATUS: Record<string, number> = {
  WHOCALLS_INVALID_INPUT: 400,
  WHOCALLS_NOT_ALLOWED: 403,
  WHOCALLS_READ_ONLY: 403,
  WHOCALLS_UNKNOWN_OPERATION: 404,
  WHOCALLS_EXCLUDED: 404,
  WHOCALLS_APPROVAL_REQUIRED: 409,
  WHOCALLS_CANCELLED: 499,
  WHOCALLS_TIMEOUT: 504,
  WHOCALLS_INVALID_JSON: 400,
  WHOCALLS_FORBIDDEN_ORIGIN: 403,
  WHOCALLS_UNKNOWN_ROUTE: 404,
  WHOCALLS_METHOD_NOT_ALLOWED: 405,
  WHOCALLS_BODY_TOO_LARGE: 413,
  WHOCALLS_UNSUPPORTED_MEDIA_TYPE: 415,
};

/** The status the handler answers a failure code with, unless the failure carries its own `status`. */
export function failureStatus(code: string): number {
  return STATUS[code] ?? 500;
}

export function createHttpHandler<App>(
  registry: Registry<App>,
  options: HttpOptions<App>,
): HttpHandler {
  const base = (options.base ?? "/operations").replace(/\/$/, "");
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const entries = new WeakMap<Operation<App>, HttpManifestOperation>();
  const entryOf = (op: Operation<App>) => {
    let entry = entries.get(op);
    if (entry === undefined) {
      entry = manifestEntry(op);
      entries.set(op, entry);
    }
    return entry;
  };

  const respond = (result: Result, status: number, headers?: Record<string, string>) =>
    Response.json(result, { status, headers });
  const refuse = (operation: string, failure: Failure, headers?: Record<string, string>) =>
    respond(refusal(operation, failure), failureStatus(failure.code), headers);

  function callerOf(request: Request): Caller | Promise<Caller> {
    if (options.caller) return options.caller(request);
    const ui = request.headers.get(CALLER_HEADER) === "ui";
    return ui && registry.options.callers.includes("ui") ? "ui" : "http";
  }

  async function contextOf(request: Request) {
    const host = await options.context(request);
    const ctx = callContext(host, await callerOf(request), request.signal);
    // A remote registry forwards its caller's read-only mode; a request can only narrow its own rights.
    if (request.headers.get(READ_ONLY_HEADER) === "1") ctx.readOnly = true;
    return ctx;
  }

  async function manifest(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams;
    const accessOnly = query.get("view") === "access";
    const named = accessOnly ? query.get("operation") : null;
    const found = await hostStep("", async () =>
      partitionRegistry(
        registry,
        await contextOf(request),
        named === null ? undefined : (op) => op.name === named,
      ),
    );
    if (found instanceof HostFailure)
      return respond(found.result, failureStatus(found.result.failure.code));
    if (accessOnly) {
      const access: HttpAccess = {
        operations: found.listed.map(({ name }) => ({ name })),
        denied: found.denied.map(({ operation, needs }) => ({ name: operation.name, needs })),
      };
      return Response.json(access);
    }
    const body: HttpManifest = {
      name: registry.options.name,
      version: registry.options.version,
      operations: found.listed.map(entryOf),
      denied: found.denied.map(({ operation, needs }) => ({ ...entryOf(operation), needs })),
    };
    return Response.json(body);
  }

  async function run(request: Request, name: string): Promise<Response> {
    // A form or a no-cors fetch from another site cannot send this type without a preflight.
    const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") {
      return refuse(name, {
        code: "WHOCALLS_UNSUPPORTED_MEDIA_TYPE",
        why: `The request body is ${type ? `\`${type}\`` : "untyped"}, and operations take JSON.`,
        fix: "Send `content-type: application/json`.",
      });
    }
    const limit = registry.get(name)?.http?.maxBytes ?? maxBytes;
    const text = await readBody(request, limit);
    if (text === undefined) {
      return refuse(name, {
        code: "WHOCALLS_BODY_TOO_LARGE",
        why: `The request body is larger than ${limit} bytes.`,
        fix: "Send a smaller input.",
      });
    }
    let input: unknown = {};
    try {
      // An empty body is the empty input, as on MCP and the CLI.
      if (text !== "") input = JSON.parse(text);
    } catch {
      return refuse(name, {
        code: "WHOCALLS_INVALID_JSON",
        why: "The request body is not JSON.",
        fix: "Send the operation's input as a JSON body.",
      });
    }
    const called = await hostStep(name, async () =>
      registry.call(name, input, await contextOf(request)),
    );
    const result = called instanceof HostFailure ? called.result : called;
    return respond(
      result,
      result.ok
        ? (registry.get(name)?.http?.status ?? 200)
        : (result.failure.status ?? failureStatus(result.failure.code)),
    );
  }

  return {
    async fetch(request) {
      const origin = foreignOrigin(request, options.origins);
      if (origin !== undefined) {
        return refuse("", {
          code: "WHOCALLS_FORBIDDEN_ORIGIN",
          why: `A page on ${origin} may not call these operations.`,
          fix: "Call from the server's own origin, or add this origin to `origins`.",
        });
      }
      const path = new URL(request.url).pathname.replace(/\/$/, "");
      if (path === base) {
        if (request.method === "GET") return manifest(request);
        return refuse("", methodFailure("GET"), { allow: "GET" });
      }
      if (!path.startsWith(`${base}/`)) {
        return refuse("", {
          code: "WHOCALLS_UNKNOWN_ROUTE",
          why: `${path} is not under ${base}.`,
          fix: `Call POST ${base}/<operation name>, or GET ${base} for the list.`,
        });
      }
      const name = path.slice(base.length + 1);
      if (request.method !== "POST") return refuse(name, methodFailure("POST"), { allow: "POST" });
      return run(request, name);
    },

    surface: () =>
      registry.operations
        .filter((op) => op.exclude?.http === undefined)
        .map((op) => ({ id: op.name, operations: [op.name] })),
  };
}

/** The definition without its functions. JSON leaves out the fields the definition leaves unset. */
function manifestEntry(op: Operation<never>): HttpManifestOperation {
  const { mcp, cli } = op;
  return {
    name: op.name,
    kind: op.kind,
    summary: op.summary,
    description: op.description,
    inputSchema: jsonSchemaOf(op),
    outputSchema: outputSchemaOf(op),
    idempotent: op.idempotent,
    additive: op.additive,
    openWorld: op.openWorld,
    longRunning: op.longRunning,
    approval: op.approval === undefined ? undefined : true,
    mcp:
      mcp === undefined
        ? undefined
        : "tool" in mcp
          ? { tool: mcp.tool, title: mcp.title }
          : "via" in mcp
            ? { via: mcp.via }
            : { catalog: true },
    cli: cli && { command: cli.command, positional: cli.positional, default: cli.default },
    exclude: op.exclude,
  };
}

/** The body as text, or `undefined` past `maxBytes`, counted before and while reading. */
async function readBody(request: Request, maxBytes: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > maxBytes) return undefined;
  if (!request.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    // Leaving the loop cancels the stream, so a sender with no or a false length stops here.
    if (size > maxBytes) return undefined;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function methodFailure(allowed: "GET" | "POST"): Failure {
  return {
    code: "WHOCALLS_METHOD_NOT_ALLOWED",
    why: `This route takes ${allowed} only.`,
    fix: allowed === "POST" ? "POST the input as a JSON body." : "GET the manifest.",
  };
}
