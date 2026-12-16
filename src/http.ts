import type { HttpManifest } from "./interfaces.ts";
import type { CallContext, Failure, Result } from "./operation.ts";
import type { Registry } from "./registry.ts";
import type { SurfaceEntry } from "./check.ts";

export interface HttpOptions<App> {
  /** Where the routes live. Defaults to `/operations`. */
  base?: string;
  /**
   * The host's context for this request: who is asking, and whether the call is read-only.
   * It cannot set `confirmedByPerson`: approval comes from `approval.check`, never from a request.
   */
  context(
    request: Request,
  ):
    | Omit<CallContext<App>, "caller" | "confirmedByPerson">
    | Promise<Omit<CallContext<App>, "caller" | "confirmedByPerson">>;
  /** Largest request body in bytes. Defaults to 1 MiB. */
  maxBytes?: number;
}

export interface HttpHandler {
  (request: Request): Promise<Response>;
  /** One entry per operation served over HTTP, for `checkInterfaces`. */
  routes(): SurfaceEntry[];
}

/** The header a UI sends so its calls count as the `ui` caller. */
export const CALLER_HEADER = "whocalls-caller";

const STATUS: Record<string, number> = {
  WHOCALLS_INVALID_INPUT: 400,
  WHOCALLS_NOT_ALLOWED: 403,
  WHOCALLS_READ_ONLY: 403,
  WHOCALLS_UNKNOWN_OPERATION: 404,
  WHOCALLS_EXCLUDED: 404,
  WHOCALLS_APPROVAL_REQUIRED: 409,
  WHOCALLS_TIMEOUT: 504,
};

export function createHttpHandler<App>(
  registry: Registry<App>,
  options: HttpOptions<App>,
): HttpHandler {
  const base = (options.base ?? "/operations").replace(/\/$/, "");
  const maxBytes = options.maxBytes ?? 1024 * 1024;

  const respond = (result: Result, status: number, headers?: Record<string, string>) =>
    Response.json(result, { status, headers });
  const refuse = (
    operation: string,
    status: number,
    failure: Failure,
    headers?: Record<string, string>,
  ) => respond({ ok: false, operation, changed: "no", failure, durationMs: 0 }, status, headers);

  async function callContext(request: Request): Promise<CallContext<App>> {
    const caller =
      request.headers.get(CALLER_HEADER) === "ui" && registry.options.callers.includes("ui")
        ? "ui"
        : "http";
    return { signal: request.signal, ...(await options.context(request)), caller };
  }

  async function manifest(request: Request): Promise<Response> {
    const ctx = await callContext(request);
    const body: HttpManifest = {
      name: registry.options.name,
      operations: registry.list(ctx).map((op) => ({
        name: op.name,
        kind: op.kind,
        summary: op.summary,
        description: op.description,
        inputSchema: op.input["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
      })),
    };
    return Response.json(body);
  }

  async function run(request: Request, name: string): Promise<Response> {
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return refuse(name, 413, {
        code: "WHOCALLS_BODY_TOO_LARGE",
        why: `The request body is larger than ${maxBytes} bytes.`,
        fix: "Send a smaller input.",
      });
    }
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      return refuse(name, 400, {
        code: "WHOCALLS_INVALID_JSON",
        why: "The request body is not JSON.",
        fix: "Send the operation's input as a JSON body.",
      });
    }
    const result = await registry.call(name, input, await callContext(request));
    return respond(result, result.ok ? 200 : (STATUS[result.failure.code] ?? 500));
  }

  const handler = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/\/$/, "");
    if (path === base) {
      if (request.method === "GET") return manifest(request);
      return refuse("", 405, methodFailure("GET"), { allow: "GET" });
    }
    if (!path.startsWith(`${base}/`)) {
      return refuse("", 404, {
        code: "WHOCALLS_UNKNOWN_ROUTE",
        why: `${path} is not under ${base}.`,
        fix: `Call POST ${base}/<operation name>, or GET ${base} for the list.`,
      });
    }
    const name = path.slice(base.length + 1);
    if (request.method !== "POST")
      return refuse(name, 405, methodFailure("POST"), { allow: "POST" });
    return run(request, name);
  };

  return Object.assign(handler, {
    routes: (): SurfaceEntry[] =>
      registry.operations
        .filter((op) => op.exclude?.http === undefined)
        .map((op) => ({ id: op.name, operations: [op.name] })),
  });
}

function methodFailure(allowed: "GET" | "POST"): Failure {
  return {
    code: "WHOCALLS_METHOD_NOT_ALLOWED",
    why: `This route takes ${allowed} only.`,
    fix: allowed === "POST" ? "POST the input as a JSON body." : "GET the manifest.",
  };
}
