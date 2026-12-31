// A registry whose operations run in another process, behind `createHttpHandler`. The adapters
// get the same contract; validation, `allow`, approval and the handlers stay on the remote side.
import { READ_ONLY_HEADER, refusal, RemoteTimeout, resultOf } from "./adapter.ts";
import type { HttpAccess, HttpManifest, HttpManifestOperation } from "./interfaces.ts";
import type { CallContext, Caller, Failure, Operation, Result, Verdict } from "./operation.ts";
import {
  cancelledFailure,
  closest,
  exclusionOf,
  hashInput,
  registerRegistryAccess,
  type Denied,
  type Registry,
} from "./registry.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

type RemoteHeaders = Headers | Record<string, string>;

/** What the `headers` function of a remote registry gets: who calls, and for a call, what it sends. */
export interface RemoteRequest<App> {
  ctx: CallContext<App>;
  /** Set for a call, unset when the registry asks what the caller may use. */
  call?: {
    operation: string;
    input: unknown;
    /** The remote's `inputHash` for this input when its schema adds no defaults: sign it to prove an approval. */
    inputHash: string;
  };
}

export interface RemoteRegistryOptions<App> {
  /** What `GET <base>` returned, from `fetchManifest` or saved at build time. */
  manifest: HttpManifest;
  /** The handler's base URL, such as `https://flags.example/operations`. */
  baseUrl: string;
  /** The interfaces this process serves. */
  callers: Caller[];
  fetch?: typeof globalThis.fetch;
  /**
   * Sent with every request: who is asking, signed for the remote's `context()`, and the proof of a
   * person's approval when `ctx.confirmedByPerson` is set. `confirmedByPerson` itself is never sent.
   */
  headers?(request: RemoteRequest<App>): RemoteHeaders | Promise<RemoteHeaders>;
  /**
   * How long a call, or a read of what the caller may use, waits for its answer. Defaults to 30
   * seconds; a call to a `longRunning` operation waits as long as it takes.
   */
  timeoutMs?: number;
}

/** A `GET` of JSON that a remote going silent, before the headers or in the body, cannot hang. */
async function readJson(options: {
  url: string;
  base: string;
  fetcher: typeof globalThis.fetch;
  headers(): RemoteHeaders | undefined | Promise<RemoteHeaders>;
  signal?: AbortSignal;
  timeoutMs: number;
  /** What `timeoutMs` bounds: the whole answer, or each wait for the headers or the next chunk. */
  bounds: "total" | "silence";
}): Promise<unknown> {
  // `fetcher` on its own: the global fetch rejects a call with another `this` in browsers and Workers.
  const { base, fetcher, signal, timeoutMs } = options;
  const timeout = new AbortController();
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  combined.throwIfAborted();
  // An injected fetch or a pending headers callback may never respond to cancellation.
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(combined.reason);
  combined.addEventListener("abort", stop);
  // Not `AbortSignal.timeout`, whose timer outlives an answer that came in time.
  const start = () => setTimeout(() => timeout.abort(), timeoutMs);
  let timer = start();
  const restart = () => {
    clearTimeout(timer);
    timer = start();
  };
  async function read(): Promise<unknown> {
    const headers = await options.headers();
    combined.throwIfAborted();
    const response = await fetcher(options.url, { headers, signal: combined });
    combined.throwIfAborted();
    if (!response.ok) throw new Error(`GET ${base} answered ${response.status}.`);
    if (options.bounds === "silence") restart();
    const watched = response.body?.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, controller) {
          if (options.bounds === "silence") restart();
          controller.enqueue(chunk);
        },
      }),
      { signal: combined },
    );
    return new Response(watched).json();
  }
  try {
    return await Promise.race([read(), stopped.promise]);
  } catch (error) {
    if (!timeout.signal.aborted) throw error;
    throw new RemoteTimeout({
      code: "WHOCALLS_TIMEOUT",
      why:
        options.bounds === "total"
          ? `Remote access read got no complete answer within ${timeoutMs} ms.`
          : `Remote manifest sent nothing for ${timeoutMs} ms.`,
      fix: "Check that the remote is up, then try again.",
    });
  } finally {
    combined.removeEventListener("abort", stop);
    clearTimeout(timer);
  }
}

/** Reads `GET <base>`: the manifest `createRemoteRegistry` builds its operations from. It fails when 30 seconds pass with nothing received. */
export async function fetchManifest(options: {
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  headers?: RemoteHeaders;
}): Promise<HttpManifest> {
  const base = options.baseUrl.replace(/\/$/, "");
  // SAFETY: a 2xx from the handler this URL names is the HttpManifest it built.
  return (await readJson({
    url: base,
    base,
    fetcher: options.fetch ?? globalThis.fetch,
    headers: () => options.headers,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    // A manifest can be over 1 MB, so a slow link may need longer in total.
    bounds: "silence",
  })) as HttpManifest;
}

/**
 * The `Registry` contract over another process's HTTP handler, for `createCli`, `createMcpServer`
 * and `checkInterfaces`. `call` forwards the input and returns the remote's `Result` untouched.
 */
export function createRemoteRegistry<App = undefined>(
  options: RemoteRegistryOptions<App>,
): Registry<App> {
  const base = options.baseUrl.replace(/\/$/, "");
  const fetcher = options.fetch ?? globalThis.fetch;
  const limit = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Denied entries are operations too: another caller may be allowed them.
  const operations = [...options.manifest.operations, ...options.manifest.denied].map((entry) =>
    operationOf<App>(entry),
  );
  const byName = new Map(operations.map((op) => [op.name, op]));

  async function headersFor(request: RemoteRequest<App>): Promise<Headers> {
    const headers = new Headers(await options.headers?.(request));
    if (request.ctx.readOnly) headers.set(READ_ONLY_HEADER, "1");
    return headers;
  }

  async function accessFor(ctx: CallContext<App>, name?: string): Promise<HttpAccess> {
    const only = name === undefined ? "" : `&operation=${encodeURIComponent(name)}`;
    // The definitions are here already, so only the decisions travel.
    // SAFETY: a 2xx from the handler this registry was configured with is the HttpAccess it built.
    return (await readJson({
      url: `${base}?view=access${only}`,
      base,
      fetcher,
      headers: () => headersFor({ ctx }),
      signal: ctx.signal,
      // Before a `longRunning` call too: only its handler takes long, not this check.
      timeoutMs: ctx.timeoutMs ?? limit,
      bounds: "total",
    })) as HttpAccess;
  }

  /** The remote's entries this caller is served here; an operation the remote added since the manifest was read has no stub. */
  function served<Entry extends { name: string }>(entries: Entry[], caller: Caller) {
    return entries.flatMap((entry) => {
      const op = byName.get(entry.name);
      return op && exclusionOf(op, caller) === undefined ? [{ entry, op }] : [];
    });
  }

  async function call(name: string, input: unknown, ctx: CallContext<App>): Promise<Result> {
    const op = byName.get(name);
    if (!op) {
      return refusal(name, {
        code: "WHOCALLS_UNKNOWN_OPERATION",
        why: `${options.manifest.name} has no operation named "${name}".`,
        fix: `Use one of: ${closest(name, [...byName.keys()]).join(", ")}.`,
      });
    }
    // The remote sees the caller `http`, so this caller's exclusions are checked here.
    const excluded = exclusionOf(op, ctx.caller);
    if (excluded) return refusal(name, { code: "WHOCALLS_EXCLUDED", why: excluded });

    const started = performance.now();
    const failed = (failure: Failure): Result => ({
      ok: false,
      operation: name,
      // The request may have reached the handler before the answer was lost.
      changed: op.kind === "read" ? "no" : "unknown",
      failure,
      durationMs: Math.round(performance.now() - started),
    });
    const waited = ctx.timeoutMs ?? (op.longRunning ? undefined : limit);
    const timeout = waited === undefined ? undefined : AbortSignal.timeout(waited);
    const signals = [ctx.signal, timeout].filter((signal) => signal !== undefined);
    const headers = await headersFor({
      ctx,
      call: { operation: name, input, inputHash: await hashInput(name, input) },
    });
    headers.set("content-type", "application/json");
    if (ctx.signal?.aborted) return refusal(name, cancelledFailure(name));
    try {
      const response = await fetcher(`${base}/${name}`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
        signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
      });
      return await resultOf(response, { operation: name, base, failed });
    } catch {
      if (timeout?.aborted) {
        return failed({
          code: "WHOCALLS_TIMEOUT",
          why: `${name} got no answer from ${base} within ${waited} ms.`,
          fix:
            op.kind === "read"
              ? "Call again with a narrower input."
              : "Check what it changed before calling again.",
        });
      }
      return failed({
        code: "WHOCALLS_REMOTE_FAILED",
        // Without the error's text: a host's own `fetch` may put a token or a query in it.
        why: `${name} could not reach ${base}.`,
        fix: "Check that the remote is up and its URL is right, then call again.",
      });
    }
  }

  async function partition(ctx: CallContext<App>, filter?: (op: Operation<App>) => boolean) {
    const access = await accessFor(ctx);
    const listed: Operation<App>[] = [];
    for (const { op } of served(access.operations, ctx.caller)) {
      if (!filter || filter(op)) listed.push(op);
    }
    const denied: Denied<App>[] = [];
    for (const { entry, op } of served(access.denied, ctx.caller)) {
      if (!filter || filter(op)) denied.push({ operation: op, needs: entry.needs });
    }
    return { listed, denied };
  }

  async function check(ctx: CallContext<App>, op: Operation<App>): Promise<Verdict | undefined> {
    if (exclusionOf(op, ctx.caller) !== undefined) return undefined;
    const access = await accessFor(ctx, op.name);
    if (access.operations.some(({ name }) => name === op.name)) return true;
    const hit = access.denied.find(({ name }) => name === op.name);
    return hit && { needs: hit.needs };
  }

  const registry: Registry<App> = {
    operations,
    options: {
      name: options.manifest.name,
      version: options.manifest.version,
      callers: options.callers,
    },
    // The remote validates and answers the output the manifest promised; the operations here are untyped stubs.
    call: call,
    async list(ctx) {
      return (await partition(ctx)).listed;
    },
    async denied(ctx): Promise<Denied<App>[]> {
      return (await partition(ctx)).denied;
    },
    get: (name) => byName.get(name),
  };
  registerRegistryAccess(registry, { partition, check });
  return registry;
}

/** An operation the adapters can serve: the remote's definition, with an input that passes everything to the remote. */
function operationOf<App>(entry: HttpManifestOperation): Operation<App> {
  // Field by field, so `needs` of a denied entry, which is about one caller, stays out.
  const { name, kind, summary, description, inputSchema, outputSchema } = entry;
  const schema = () => inputSchema;
  return {
    name,
    kind,
    summary,
    description,
    idempotent: entry.idempotent,
    additive: entry.additive,
    openWorld: entry.openWorld,
    longRunning: entry.longRunning,
    approval: entry.approval && "person",
    http:
      entry.http && Number.isInteger(entry.http.maxBytes) && entry.http.maxBytes > 0
        ? { maxBytes: entry.http.maxBytes }
        : undefined,
    mcp: entry.mcp,
    cli: entry.cli,
    exclude: entry.exclude,
    input: {
      "~standard": {
        version: 1,
        vendor: "whocalls-remote",
        // The remote validates, so a call reaches it and its issues come back in the Result.
        validate: (value) => ({ value }),
        jsonSchema: { input: schema, output: schema },
      },
    },
    ...(outputSchema && {
      output: {
        "~standard": {
          version: 1,
          vendor: "whocalls-remote",
          validate: (value) => ({ value }),
          jsonSchema: { input: () => outputSchema, output: () => outputSchema },
        },
      },
    }),
    run: () => {
      throw new Error(`${name} runs in the remote process; call it through the registry.`);
    },
  };
}
