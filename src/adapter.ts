// What the CLI, MCP and HTTP adapters share: the host's context, the failures an adapter makes
// itself, the rule for requests from a browser, and the reading of a request body up to a limit.
// The client and the remote registry share the reading of an HTTP answer.
import {
  OperationError,
  type CallContext,
  type Caller,
  type Failure,
  type Operation,
  type Result,
} from "./operation.ts";

/** What the host knows about the caller. The adapter sets `caller`, and only the CLI sets `confirmedByPerson` and `timeoutMs`. */
export type HostContext<App = unknown> = Omit<
  CallContext<App>,
  "caller" | "confirmedByPerson" | "timeoutMs"
>;

/** The header a UI sends so its calls count as the `ui` caller. */
export const CALLER_HEADER = "whocalls-caller";

/** The header a request sends to be read-only. It can only narrow what the host's context allows. */
export const READ_ONLY_HEADER = "whocalls-read-only";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A failure the adapter answers with itself, before any handler runs. */
export function refusal(operation: string, failure: Failure): Extract<Result, { ok: false }> {
  return { ok: false, operation, changed: "no", failure, durationMs: 0 };
}

function isResultFor(body: unknown, operation: string): body is Result {
  if (!isRecord(body) || typeof body.durationMs !== "number") return false;
  if (body.ok === true) {
    // JSON leaves out output when the handler returns undefined.
    return body.operation === operation && (body.changed === "yes" || body.changed === "no");
  }
  return (
    body.ok === false &&
    // The handler can refuse a request before it knows the operation.
    (body.operation === operation || body.operation === "") &&
    (body.changed === "no" || body.changed === "unknown") &&
    isRecord(body.failure) &&
    typeof body.failure.code === "string" &&
    typeof body.failure.why === "string"
  );
}

/** Read the operation's result regardless of the HTTP status. */
export async function resultOf(
  response: Response,
  call: { operation: string; base: string; failed(failure: Failure): Result },
): Promise<Result> {
  const body = parseJson(await response.text());
  if (isResultFor(body, call.operation)) return body;
  return call.failed({
    code: "WHOCALLS_BAD_RESPONSE",
    why: `${call.base} answered ${call.operation} with HTTP ${response.status} and no whocalls Result.`,
    fix: "Check the URL and the credentials the request sends.",
    status: response.status >= 400 ? response.status : 502,
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON, such as a proxy's HTML page: the caller reports the status, not the parser's error.
    return undefined;
  }
}

const inputSchemas = new WeakMap<object, Record<string, unknown>>();
const outputSchemas = new WeakMap<object, Record<string, unknown>>();

/** Deep-clones and freezes a JSON value so callers cannot mutate cached schemas or inputs. */
export function freezeJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map(freezeJson)) as unknown as T;
  const entries = Object.entries(value).map(([key, item]) => [key, freezeJson(item)]);
  return Object.freeze(Object.fromEntries(entries)) as T;
}

/** The input's JSON Schema, as every interface publishes it. */
export function jsonSchemaOf(op: Operation<never>): Record<string, unknown> {
  let schema = inputSchemas.get(op.input);
  if (schema === undefined) {
    schema = freezeJson(op.input["~standard"].jsonSchema.input({ target: "draft-2020-12" }));
    inputSchemas.set(op.input, schema);
  }
  return schema;
}

/** The output's JSON Schema as written, or `undefined` for an operation with no `output`. */
export function outputSchemaOf(op: Operation<never>): Record<string, unknown> | undefined {
  if (op.output === undefined) return undefined;
  let schema = outputSchemas.get(op.output);
  if (schema === undefined) {
    schema = freezeJson(op.output["~standard"].jsonSchema.output({ target: "draft-2020-12" }));
    outputSchemas.set(op.output, schema);
  }
  return schema;
}

/**
 * The call context from the host's. The types keep `caller`, `confirmedByPerson` and `timeoutMs`
 * out of a host context, but a cast or plain JavaScript can still return them, so they go here too.
 */
export function callContext<App>(
  host: HostContext<App>,
  caller: Caller,
  signal: AbortSignal | undefined,
): CallContext<App> {
  const ctx: CallContext<App> = { ...host, caller };
  delete ctx.confirmedByPerson;
  delete ctx.timeoutMs;
  const joined =
    host.signal && signal ? AbortSignal.any([host.signal, signal]) : (host.signal ?? signal);
  if (joined) ctx.signal = joined;
  return ctx;
}

/** A permission check, or a read of a remote's access or manifest, that passed its limit. Its text is ours, so a caller may see it. */
export class ReadTimeout extends OperationError {}

/** A step that ran host code, such as `context`, `allow` or `approval.check`, and threw. */
export class HostFailure {
  readonly result: Extract<Result, { ok: false }>;

  constructor(operation: string, timeout?: ReadTimeout) {
    this.result = refusal(
      operation,
      timeout?.failure ?? {
        code: "WHOCALLS_HOST_FAILED",
        why: `The host failed before ${operation || "the request"} could run: one of its own functions, such as context, allow or approval.check, threw.`,
        fix: "This is a bug in the host, not in the call. Its error is not shown because it may hold secrets; check the host's logs.",
      },
    );
  }
}

/** Runs a step that calls host code. Any throw becomes a `HostFailure`, without its message unless it is a `ReadTimeout`. */
export async function hostStep<T>(
  operation: string,
  step: () => T | Promise<T>,
): Promise<T | HostFailure> {
  try {
    return await step();
  } catch (error) {
    // The message reaches the caller, and a host error may carry a token or a query.
    return new HostFailure(operation, error instanceof ReadTimeout ? error : undefined);
  }
}

/** The `Origin` of a browser request from a site that is neither the server's own nor in `origins`. */
export function foreignOrigin(
  request: Request,
  origins: readonly string[] = [],
): string | undefined {
  const origin = request.headers.get("origin");
  if (origin === null || origin === new URL(request.url).origin || origins.includes(origin)) {
    return undefined;
  }
  return origin;
}

/** The body as text, or `undefined` past `maxBytes`, counted before and while reading. */
export async function readBody(request: Request, maxBytes: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > maxBytes) return undefined;
  if (!request.body) return "";
  const decoder = new TextDecoder();
  // A string piece costs about 32 bytes on top of its text, so tiny chunks gather here first.
  let batch: Uint8Array | undefined;
  let batched = 0;
  let size = 0;
  let text = "";
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode(batch?.subarray(0, batched));
      size += value.byteLength;
      if (size > maxBytes) {
        // Cancellation can wait for a request clone that the host reads after our response.
        void reader.cancel().catch(() => {
          // A cleanup failure cannot change the size already observed.
        });
        return undefined;
      }
      const tiny = value.byteLength < 64;
      if (batch && (!tiny || batched + value.byteLength > batch.length)) {
        text += decoder.decode(batch.subarray(0, batched), { stream: true });
        batched = 0;
      }
      if (tiny) {
        batch ??= new Uint8Array(4096);
        batch.set(value, batched);
        batched += value.byteLength;
      } else {
        text += decoder.decode(value, { stream: true });
      }
    }
  } finally {
    reader.releaseLock();
  }
}
