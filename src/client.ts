import { CALLER_HEADER, resultOf } from "./adapter.ts";
import type { Result, ResultOf } from "./operation.ts";
import type {
  OperationInput,
  OperationName,
  OperationOutput,
  RegistryOperation,
} from "./registry.ts";

export interface ClientOptions {
  /** The handler's base URL, such as `/operations` or `https://flags.example/operations`. */
  baseUrl: string;
  /** Send the `whocalls-caller: ui` header, so calls count as the `ui` caller. Defaults to `http`. */
  caller?: "ui" | "http";
  fetch?: typeof globalThis.fetch;
  /** Sent on every call. A function runs before each call, for tokens that rotate. */
  headers?: ClientHeaders | (() => ClientHeaders | Promise<ClientHeaders>);
}

export interface CallOptions {
  /** Aborts the request. The call then rejects with the signal's reason, as `fetch` does. */
  signal?: AbortSignal;
}

type ClientHeaders = Headers | Record<string, string>;

type CallResult<R, Name extends OperationName<R>> = ResultOf<
  OperationOutput<R, Name>,
  Extract<RegistryOperation<R>, { name: Name }>["kind"]
>;

type Call<R, Name extends OperationName<R>> = (
  input: OperationInput<R, Name>,
  options?: CallOptions,
) => Promise<CallResult<R, Name>>;

// `flags.set` becomes `{ flags: { set: Call } }`; the union of names becomes an intersection of trees.
type Tree<
  R,
  Rest extends string,
  Full extends OperationName<R>,
> = Rest extends `${infer Head}.${infer Tail}`
  ? { [K in Head]: Tree<R, Tail, Full> }
  : { [K in Rest]: Call<R, Full> };
type Intersect<U> = (U extends unknown ? (union: U) => void : never) extends (all: infer I) => void
  ? I
  : never;

/** `client.flags.set(input, options?)` for each operation of the registry type, and `client.call(name, input, options?)`. */
export type Client<R> = Intersect<
  OperationName<R> extends infer Name extends OperationName<R>
    ? Name extends string
      ? Tree<R, Name, Name>
      : never
    : never
> & {
  call<Name extends OperationName<R>>(
    name: Name,
    input: OperationInput<R, Name>,
    options?: CallOptions,
  ): Promise<CallResult<R, Name>>;
};

/** Pass `typeof registry` as a type argument: the UI imports the type and ships none of the server code. */
export function createClient<R>(options: ClientOptions): Client<R> {
  const base = options.baseUrl.replace(/\/$/, "");

  async function call(name: string, input: unknown, { signal }: CallOptions = {}): Promise<Result> {
    const started = performance.now();
    const headers = new Headers(
      typeof options.headers === "function" ? await options.headers() : options.headers,
    );
    headers.set("content-type", "application/json");
    if (options.caller === "ui") headers.set(CALLER_HEADER, "ui");
    const response = await (options.fetch ?? globalThis.fetch)(`${base}/${name}`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
      signal,
    });
    return resultOf(response, {
      operation: name,
      base,
      failed: (failure) => ({
        ok: false,
        operation: name,
        // The client has only the registry's type, so it cannot tell a read from a write.
        changed: "unknown",
        failure,
        durationMs: Math.round(performance.now() - started),
      }),
    });
  }

  // `then` stays undefined, or `await` would take the client for a promise and never settle.
  const step = (segments: string[], key: string | symbol): unknown =>
    typeof key === "string" && key !== "then" ? branch([...segments, key]) : undefined;
  const branch = (segments: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_target, key) => step(segments, key),
      apply: (_target, _this, [input, callOptions]) => call(segments.join("."), input, callOptions),
    });

  return new Proxy(
    {},
    { get: (_target, key) => (key === "call" ? call : step([], key)) },
  ) as Client<R>;
}
