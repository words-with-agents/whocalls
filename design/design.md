# whocalls design

whocalls keeps the list of what a tool can do, serves each operation to its callers through the interface that fits them, and fails the build when an interface is left out without a written reason.

This file is the contract. Code, tests and README follow it. A change to behaviour described here changes this file in the same commit.

## Rules the library enforces

1. **One list.** Every capability is an operation in a registry. CLI, MCP, HTTP and the typed client are adapters over `registry.call`. No adapter runs a handler any other way.
2. **Operations are jobs.** An operation is something a person would name (`flags.set`, `keys.create`). A step nobody asks for alone is a function inside a handler, or an operation that says `mcp: { via }`.
3. **MCP tools are declared, never derived.** There is no option that turns every operation into a tool. For each operation the registry serves over MCP, the definition says exactly one of: `mcp: { tool, title }`, `mcp: { via }`, `mcp: { catalog: true }`, or `exclude: { mcp: reason }`.
4. **CLI and HTTP are one command and one route per operation**, unless excluded with a reason.
5. **Exclusions carry a reason.** `exclude: { <caller>: "<why, and where to do it instead>" }`. An empty reason throws at definition. Calling an excluded operation through that caller returns the reason.
6. **A model cannot approve its own call.** Approval never travels in the operation input. An operation with `approval` runs only when the host's `approval.check` confirms a grant bound to the operation name, the hash of the validated input and the actor.
7. **One boundary.** `allow` runs when an adapter lists operations and again on every call, including calls to operations the list hid.
8. **Results say what changed.** Every call returns `changed: "yes" | "no" | "unknown"`. A handler of a `write` or `destructive` operation that throws after it started reports `unknown`, never "nothing changed". Write and destructive operations need a `report`.
9. **Read-only mode is one filter.** A call with `readOnly: true` refuses every operation whose kind is not `read`, unless `readOnlyWhen(input)` is true.
10. **The check reads served interfaces.** `checkInterfaces` compares the registry with what each interface serves, in both directions.

## Dependencies

- Runtime: `readerly`, used only by `whocalls/cli`. Nothing else.
- Input schemas: any [Standard Schema](https://standardschema.dev) that also implements Standard JSON Schema (valibot, zod, arktype). The two interfaces are copied into `src/standard-schema.ts` as types, as the spec allows, so there is no dependency.
- MCP: implemented here over JSON-RPC 2.0. No SDK.
- Failures follow the shape of a [nostics](https://github.com/vercel-labs/nostics) diagnostic (`code`, `why`, `fix`, `docs`) by shape, with no dependency, so `readerly/nostics` formats them.
- Web platform only in the core, `mcp`, `http`, `client` and `remote` (`Request`, `Response`, `crypto.subtle`, `AbortSignal`), so they run on Node, Workers and the browser. `cli`, `bin` and `vite` use Node.

## Modules

| Subpath | File | What it holds |
| --- | --- | --- |
| `whocalls` | `src/index.ts` | `defineOperation`, `createRegistry`, result and failure types, `HostContext`, `unchanged`, `OperationError`, `formatMatrix` |
| `whocalls/mcp` | `src/mcp.ts` | `createMcpServer`, and `toolOf` and `toolHints` for a hand-written server |
| `whocalls/http` | `src/http.ts` | `createHttpHandler`, `failureStatus`, `CALLER_HEADER` |
| `whocalls/client` | `src/client.ts` | `createClient` |
| `whocalls/remote` | `src/remote.ts` | `createRemoteRegistry`, `fetchManifest` |
| `whocalls/cli` | `src/cli.ts` | `createCli` |
| `whocalls/check` | `src/check.ts` | `checkInterfaces`, `checkBoundary`, the surface helpers |
| `whocalls/vite` | `src/vite.ts` | `scanClientCalls`, `whocallsUi` Vite plugin |
| (internal) | `src/adapter.ts` | What the CLI, MCP and HTTP adapters share: `HostContext`, the call context they build from it, the failures they make themselves, the JSON Schema call and the `Origin` rule. The client and the remote registry read an HTTP answer with its `resultOf` |
| bin `whocalls` | `src/bin.ts` | `whocalls <module>` prints the operation by caller matrix of a module that exports a registry as `registry` or by default. Use `--json` for JSON output. `--help` (`-h`) and `--version` (`-v`) print plain text to stdout without a banner and exit 0. Help lines fit in 80 columns. An unknown option exits 2 with the option name and a hint to run `whocalls --help`. A missing module argument or file also exits 2. A package Node cannot find keeps Node's `ERR_MODULE_NOT_FOUND` and message, plus a fix that says to install the dependencies. Node's `ERR_UNKNOWN_FILE_EXTENSION` on a `.ts` file becomes `WHOCALLS_NO_TYPESCRIPT` and `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` becomes `WHOCALLS_TYPESCRIPT_SYNTAX`, each with the Node version or flag that runs it |

## Core

```ts
type Kind = "read" | "write" | "destructive";
type Caller = "cli" | "mcp" | "http" | "ui" | (string & {});

/** `Input` is what the handler gets after validation, `Accepts` what a caller sends, which differs when the schema has defaults. */
interface OperationDefinition<App, Input, Output, Accepts = Input> {
  /** Two or more segments joined by dots. A segment is kebab case: lowercase letters and digits, starting with a letter, with single hyphens inside (`flags.set`, `app-env.set`, `queue.jobs-retry`). */
  name: string;
  kind: Kind;
  /** One line for lists: CLI command tables, the MCP catalog search. Defaults to the first sentence of `description`. */
  summary?: string;
  /** When to use it, its side effects and when it declines. CLI `--help` and the MCP tool description. */
  description: string;
  input: StandardSchemaV1<Accepts, Input> & StandardJSONSchemaV1<Accepts, Input>;
  /** Schema of what `run` returns: it types `Output`, and MCP and HTTP publish it as `outputSchema`. A contract for callers, never validated at runtime. */
  output?: StandardSchemaV1<unknown, Output> & StandardJSONSchemaV1<unknown, Output>;
  run(input: Input, ctx: RunContext<App>): Output | Promise<Output>;
  /** One sentence on what happened, for people and models. Required for write and destructive. */
  report?(output: Output, input: Input): string;
  /** Called with no input to list, with the input to call. Return `true`, or what the caller lacks. May be async. */
  allow?(ctx: CallContext<App>, input?: Input): Verdict | Promise<Verdict>; // Verdict = true | { needs: string }
  /** `"person"`, or a predicate on the input, for operations a person must approve outside the model. */
  approval?: "person" | ((input: Input) => boolean);
  /** A call with this input writes nothing, such as a dry run. */
  readOnlyWhen?(input: Input): boolean;
  idempotent?: boolean;
  /** A write that only adds and never overwrites or removes, such as posting a comment. Only on `write`. */
  additive?: true;
  /** Stops the handler after this many milliseconds, in place of the registry's `timeoutMs`. `allow` gets as long before it. */
  timeoutMs?: number;
  /** It can take minutes: its handler has no default timeout and no remote request limit, and MCP and the CLI tell the caller to wait. */
  longRunning?: true;
  /** `true` when it reaches outside the app, such as a third-party API; `false` when it stays inside. MCP `openWorldHint`. */
  openWorld?: boolean;
  /** This route's body limit in bytes, in place of the handler's `maxBytes`, and the status of a success, 200 to 299 except 204 and 205. Not with `exclude.http`. */
  http?: { maxBytes?: number; status?: number };
  mcp?:
    | { tool: string; title: string; format?(output: Output): string }
    | { via: string }
    | { catalog: true; format?(output: Output): string };
  cli?: {
    command?: string[];
    positional?: string[];
    /** The command's group, its words without the last, runs it too: `mytool flags` for `flags list`. */
    default?: true;
    /** What a successful call prints, in place of the message or the output as JSON. */
    format?(output: Output): string;
    /** The exit code of a successful call, such as 1 for a check that found problems. The `Result` stays `ok: true`. */
    exitCode?(output: Output): number;
  };
  /** Reason per caller that does not get this operation. */
  exclude?: Partial<Record<Caller, string>>;
}

/** An `Operation` is its definition with `summary` filled in and `name` kept as a literal type. */
// The result also keeps `kind` as a literal and, for a definition with `mcp.tool`, a required `mcp.tool` and `mcp.title`.
function defineOperation<App = unknown>(): <const Name extends string, const K extends Kind, Input, Output, Accepts = Input>(
  definition: OperationDefinition<App, Input, Output, Accepts> & { name: Name; kind: K },
) => Operation<App, Input, Output, Name, Accepts> & { kind: K };

interface RegistryOptions<App> {
  /** The tool's name: the CLI binary, the MCP server name. */
  name: string;
  /** The tool's version: `--version` and the MCP server info. */
  version: string;
  /** The interfaces this tool serves. An operation must be reachable or excluded on each. */
  callers: Caller[];
  /** Runs before every operation's own `allow`. */
  allow?(ctx: CallContext<App>, operation: Operation<App>): Verdict | Promise<Verdict>;
  approval?: {
    /** True when a person approved this exact request. The host stores and consumes grants. False asks for an approval; a `Failure` refuses with the host's own code, why, fix and status. */
    check(request: ApprovalRequest<App>): boolean | Failure | Promise<boolean | Failure>;
    /** Where a signed-in person approves it. Returned in the failure, and by MCP as URL elicitation. */
    url?(request: ApprovalRequest<App>): string | Promise<string>;
  };
  /** Explains a name the registry does not have, such as an operation of a feature that is off. */
  unknown?(name: string): { why: string; fix?: string } | undefined;
  /** Called after every call, for usage counts and audit (whoacted), in the order the calls finish. Errors here are swallowed. */
  onCall?(event: CallEvent): void | Promise<void>;
  /** The limit for an operation without its own `timeoutMs`, and for reading what the caller may use. `allow` and the handler each get all of it. A `longRunning` handler has none unless it sets its own. */
  timeoutMs?: number;
  docs?(code: string): string | undefined;
}

/** `App` is inferred from the operations, so `allow` and `approval` see the host's context type. */
function createRegistry<const Ops extends readonly Operation[]>(operations: Ops, options: RegistryOptions<AppOf<Ops>>): Registry<AppOf<Ops>, Ops>;

interface CallEvent {
  caller: Caller;
  user?: CallContext["user"];
  actor?: CallContext["actor"];
  /** The operation whose handler made this call through `ctx.call`. */
  parent?: string;
  result: Result;
  /** What the handler or `report` threw when it was not an `OperationError`. Only the host gets it. */
  error?: unknown;
}

// What the typed client reads from `typeof registry`.
type OperationName<R>;                // "flags.find" | "flags.set" | ...
type OperationInput<R, Name>;         // what a caller sends, before validation
type OperationOutput<R, Name>;        // the handler's output
```

`onCall` is awaited, so an audit write lands before the caller gets its result, and it receives nested calls too, with `parent` set. The outermost call waits for the writes of every nested call that finished before it. A time limit ends that wait: a nested write still open when the limit of a handler it was made under passes is left running, its error is swallowed, and the outermost call ends with what its handler returned, or `WHOCALLS_TIMEOUT` when the handler had not finished. Without a limit, a nested write that never settles holds the outermost call, and cancelling does not end the wait. The outermost call's own write has no time limit and starts even if nested writes are queued.

A nested `ctx.call` returns to its handler without waiting for its own write, so those writes can overlap. A handler cannot count on reading them, and an `onCall` that writes through a transaction its handler opened may run after the commit: give the audit its own connection, which also keeps it when the transaction rolls back. Nested writes start in finish order. A write keeps its slot until it settles, even past its deadline. Further writes queue until a slot opens. A nested timeout whose own audit queues behind other writes propagates immediately to its handler. If that audit starts while the outermost caller is still waiting, the caller waits for it up to its enclosing deadline. Two cases still wait: a nested call that finds 8 of the outermost call's writes in flight, its own included, so a handler that makes calls in turn never has more than 8 open and leaves room in a connection pool of 10, and a nested call that finishes after the outermost call, since nothing else would wait for it.

It is the one place an unexpected error's text goes: `error` is set on the call whose handler or `report` threw it, and not on the outer call that passes the nested failure on.

`createRegistry` throws an `OperationDefinitionError` naming the operation when:

- a name is malformed or duplicated, or two operations claim one MCP tool name or one CLI command;
- `description` is empty, or a write or destructive operation has no `report`, with an example to paste: `` report: (output, input) => `Set ${input.flag} to ${output.state}.` ``;
- an operation has neither an `mcp` entry nor `exclude.mcp` while `callers` includes `"mcp"`, or has both;
- `mcp.tool` is not snake case or is one of the four catalog tool names, `mcp.via` names a missing operation, an operation that is not a `tool`, or one whose kind is weaker than the covered operation (`read` < `write` < `destructive`);
- an `exclude` reason is empty, or names a caller that is neither built in (`cli`, `mcp`, `http`, `ui`) nor served, so one operation list can feed registries that serve different callers;
- `additive` is set on a `read` or `destructive` operation;
- `cli.default` is set on a one-word command, on two commands of one group, or on a group whose words are another operation's command;
- an operation has `approval` and the registry has no `approval.check`;
- an input schema lacks `~standard.validate` or `~standard.jsonSchema`.

The MCP rules apply only when `callers` includes `"mcp"`, and the CLI command and default rules only among operations served to `"cli"`, so one operation list can feed registries that serve different callers.

### Calling

```ts
interface CallContext<App> {
  caller: Caller;
  app: App;
  /** The person responsible. */
  user?: { id: string; name?: string };
  /** The agent or program acting for them. */
  actor?: { id: string; kind: "agent" | "program"; name?: string };
  readOnly?: boolean;
  signal?: AbortSignal;
  /** Set only by an adapter that asked a person directly, such as the CLI prompt in a terminal. */
  confirmedByPerson?: boolean;
  /** How long `allow` and then the handler may each take, in milliseconds, in place of every other limit. Only the CLI's `--timeout` sets it. */
  timeoutMs?: number;
}

interface RunContext<App> extends CallContext<App> {
  /** Aborts on the caller's abort or the timeout, until the call settles. Work left running needs a signal of the host's, from `app`. */
  signal: AbortSignal;
  /** Runs another operation through the same pipeline and context, and returns its output or throws its failure. */
  call<Output, Accepts>(operation: Operation<App, unknown, Output, string, Accepts>, input: Accepts): Promise<Output>;
  call(name: string, input: unknown): Promise<unknown>;
}

registry.call(name: string, input: unknown, ctx: CallContext<App>): Promise<Result>;
// A literal name that the registry has checks the input and returns Result<Output>; see below.
registry.list(ctx: CallContext<App>): Promise<Operation<App>[]>; // served to ctx.caller, allowed, and under readOnly only reads and operations with readOnlyWhen
registry.denied(ctx: CallContext<App>): Promise<Denied<App>[]>; // served to ctx.caller but left out of list, each with { operation, needs }
registry.get(name: string): Operation<App> | undefined;
registry.operations: readonly Operation<App>[];
registry.options: RegistryOptions<App>;
```

Operations are defined before the registry, so `ctx.call` is typed when it gets the operation itself and untyped when it gets a name. It throws an `OperationError` carrying the nested failure without `changed`, so a write handler that lets it through reports `unknown`.

The pipeline, in order. The first failing step returns its failure.

1. Find the operation: `WHOCALLS_UNKNOWN_OPERATION`. The host's `unknown(name)` gives the why and fix when it returns them; otherwise the fix lists the closest names. The code is the same either way. The CLI's unknown command and MCP's unknown tool never name an operation, so `unknown` does not see them, and a remote registry answers an unknown name itself.
2. Excluded for `ctx.caller`: `WHOCALLS_EXCLUDED`, with the reason as `why`. An `mcp: { via }` operation counts as excluded for `"mcp"`, with a reason that names its `via`. A nested `ctx.call` skips this step, because `via` and jobs reach operations their caller cannot call directly.
3. Validate the input: `WHOCALLS_INVALID_INPUT`, with each issue and its path. `issues` and `why` carry the first 100. Past that, `why` starts with how many there are, so a caller knows that correcting the listed ones is not enough. A path over 1,000 characters is cut there and ends in `…`. Both limits are fixed: they bound an answer whose size the sender would otherwise choose.
4. Read-only: `WHOCALLS_READ_ONLY`.
5. `allow` of the registry, then of the operation: `WHOCALLS_NOT_ALLOWED`, with `needs`. The two together may take `ctx.timeoutMs`, else the operation's `timeoutMs`, else the registry's, before a `longRunning` operation too, since only its handler takes long. Past it the call fails with `WHOCALLS_TIMEOUT` and `changed: "no"`, and the handler never runs, however late `allow` answers. This wait is apart from the handler's in step 8, so a slow `allow` takes no time from the handler, and a call can wait for the limit twice. With no limit set, `allow` may take as long as it needs: a default would fail hosts whose slow lookups work today. `allow` itself is not stopped, only left behind, and its late answer or error is dropped. This affects a host that sets a limit and whose async `allow` can take longer: such a call fails even when the late answer would have been yes, so the host raises that `timeoutMs`. An `allow` that answers synchronously, or none, starts no timer.
6. Approval, when `approval` is `"person"` or its predicate returns true, unless `ctx.confirmedByPerson`: `approval.check({ operation, inputHash, input, ctx })`. False gives `WHOCALLS_APPROVAL_REQUIRED` with `approvalUrl` when `approval.url` exists. A `Failure` is returned as it is, with `changed: "no"`: the host's gate on the parsed input, such as a 409 with its own code. Its `status` follows the rule of an `OperationError`'s. It is final for the call, so no adapter asks a person or offers a URL for it. This is the only host gate after `allow`; it decides from `ctx`, and an input field never counts as approval. `inputHash` is the SHA-256, in hex, of the operation name, a line break, and the validated input as `JSON.stringify` with every object's keys sorted.
7. Cancelled: when `ctx.signal` is aborted before the handler starts, `WHOCALLS_CANCELLED` with `changed: "no"`, and the handler never runs. Cancellation ends the wait for `allow` at once, and is checked after hashing the input and after each asynchronous approval step, before acting on its result. A call cancelled during permission checks or hashing never reaches `approval.check`. A grant that `approval.check` consumed before the final check stays consumed, and a new call needs a new one. The wait for `approval.check` and `approval.url` has no limit, since a person may be answering, and a cancel does not cut it short: the caller would hear "cancelled" while the check might still consume the grant. A nested `ctx.call` skips this step, because a cancelled handler may use it to release a lock or undo a step. A remote registry checks before it sends the request.
8. Run, with `ctx.signal` joined with the timeout: `ctx.timeoutMs`, else the operation's `timeoutMs`, else the registry's, which a `longRunning` operation skips. A timeout gives `WHOCALLS_TIMEOUT` with the elapsed time and the limit. Once the handler returns, throws or times out, its signal stops following `ctx.signal`, so a listener it left behind does not stay in memory while the outer signal lives. A later abort therefore does not reach work the handler left running, or a stream it returned: the host gives such work a signal of its own through `app`. There is no weak link in its place: it would stop some of that work only if garbage collection had not run yet, and a missed abort would look random. A nested `ctx.call` still running then, or made later, keeps following the outer signal through permission checks, approval and the handler. This includes calls started during abort dispatch. Passing a finished handler’s signal directly to a new registry call gives it only that signal. Cancellation follows the signal’s aborted state even when another listener stops event propagation or dispatches a synthetic event. A thrown `OperationError` gives its own code, why and fix, which its author wrote for the caller. Any other throw gives `WHOCALLS_FAILED` with a `why` that names the operation and says it failed unexpectedly, without the error's text, which may hold a token or a query: the error goes to `onCall` as `error`.
9. Report: `report(output, input)` becomes `message`. A throwing `report` gives `WHOCALLS_FAILED`, also without the error's text, with the `changed` of a throwing handler, since the handler already ran.

`registry.call` is typed by name: with a literal operation name of the registry, `input` is that operation's `OperationInput` and the result is `ResultOf<OperationOutput, Kind>`, so a wrong input is a type error. A name known only as a `string` keeps `input: unknown` and `Result`. The types do not replace validation: the pipeline still validates every input, since adapters and models send what the types never saw.

**Output.** `output` is the contract for callers, not a step of the pipeline: step 8's return value goes to `report` and the `Result` without validation. A handler that returns another shape still succeeds, because failing a call whose side effects already ran helps no one, and a schema check on every call costs time for a mistake the type already catches. `createRegistry` throws only when `output` has no `~standard.jsonSchema.output`.

**HTTP entry.** `http.maxBytes` must be a positive whole number and `http.status` a whole number from 200 to 299. The registry rejects 204 and 205 because every call returns a JSON result. Setting both `http` and `exclude.http` is a definition error. The status applies only to a successful result. A failure keeps the status of its code.

`registry.call` throws only when host code it runs before the handler throws: `allow`, `approval.check` or `unknown`. `allow` may be async, for a host whose permissions need a lookup, such as a section grant in a database, so `list` is async and every adapter awaits it: `tools/list`, the manifest and CLI help. `list` runs `allow` for the listed operations side by side, and `call` runs the same `allow`, so for one context the list and the call agree. Either one stops waiting when `ctx.signal` aborts, and throws its reason, or past `ctx.timeoutMs`, else the registry's `timeoutMs`, and throws an `OperationError` with `WHOCALLS_TIMEOUT`: one `allow` that hangs fails the whole list, as one that throws does, and never shows its operation. An operation's own `timeoutMs` does not count there, since one short limit would fail every list. `denied` runs the same verdicts and keeps the rest: `needs` from `allow`, or "a session that can write" for a write that read-only mode drops. Adapters show it so a caller can tell a missing permission from a missing feature. A host that already holds the permissions loads them in its adapter's `context()` and returns a plain verdict. Authentication, and its 401, runs in the host before `fetch`.

Built-in registries compute the listed and denied entries for one HTTP manifest together. The handler may reuse metadata while an operation object is live. Each request gets fresh access decisions. `search_operations` and the CLI's help for one group match first and run `allow` only for the matches, so an `allow` that throws for another operation does not fail them. A remote registry still makes its one access request for every operation, even when nothing matches, so a remote that refuses the caller fails the search as it fails the list. A custom registry runs its own `list`, and the matches are picked from it. MCP checks a named catalog operation directly in a local registry, within the limit a call to it would have, and makes one access request, for that operation alone, in a remote registry. For a custom registry, MCP consults `denied` only when `list` omits the requested catalog operation.

### Adapters

The CLI, MCP and HTTP adapters share `src/adapter.ts`:

```ts
/** What the host knows about the caller. The adapter sets `caller`; only the CLI prompt sets `confirmedByPerson`, and only `--timeout` sets `timeoutMs`. */
type HostContext<App> = Omit<CallContext<App>, "caller" | "confirmedByPerson" | "timeoutMs">;
```

- The adapter joins the host signal with the transport signal when both are present. Each adapter builds the call context from the host's with one function, which sets `caller` and deletes `confirmedByPerson` and `timeoutMs` at run time too, so a cast or plain JavaScript cannot approve a call or lift its limit through the context. A nested `ctx.call` runs without `timeoutMs`: the outer call's timer bounds it.
- A `context`, `allow`, `approval.check`, `unknown` or HTTP `caller` that throws fails the call with one `Result`: `WHOCALLS_HOST_FAILED`, `changed: "no"`, and a `why` without the error's message, which may hold a token or a query. A list, a catalog check or a remote registry's read that passes its limit is the exception: it fails with `WHOCALLS_TIMEOUT`, `changed: "no"`, and the text the library wrote. HTTP answers the first with 500 and the second with 504, the CLI with exit code 1, MCP `tools/call` with an `isError` tool result. The CLI answers any other throw of host code, such as `cli.format`, with the same code and no text either.
- Each adapter has a static, synchronous `surface(): SurfaceEntry[]` for `checkInterfaces`: what it serves, ignoring `allow` and read-only mode, which depend on who asks.

```ts
type Result<Output = unknown> =
  | { ok: true; operation: string; changed: "yes" | "no"; output: Output; message?: string; durationMs: number }
  | { ok: false; operation: string; changed: "no" | "unknown"; failure: Failure; durationMs: number };

interface Failure {
  code: string; // WHOCALLS_* or the handler's own
  why: string;
  fix?: string;
  docs?: string;
  needs?: string;
  approvalUrl?: string;
  issues?: { path: string; message: string }[];
  /** The HTTP status for a handler's own code, set through `OperationError`; 400 to 599, else the constructor throws a `RangeError`. */
  status?: number;
  /** A JSON object the handler set through `OperationError`, such as who holds a lock. */
  details?: Record<string, unknown>;
}
```

`details` is for a caller that acts on the failure in code. It reaches every caller unchanged: `registry.call`, the HTTP body, the typed client, a remote registry, MCP `structuredContent` and the CLI's `--json`. The CLI's output for a person leaves it out, so what they need goes in `why` or `fix`.

A write or destructive operation has a `report`, so its success always has a `message`. `registry.call` with a literal name and the typed client return `ResultOf<Output, Kind>`, which types `message` as `string` for those two kinds. `defineOperation` keeps `kind` as a literal type for this.

`changed` for a success is `"no"` for a read, a `readOnlyWhen` call, or a handler that returned `unchanged(output, message)`, and `"yes"` otherwise. For a failure it is `"no"` when the handler never started, the kind is `read` or `readOnlyWhen` was true, and `"unknown"` when a write or destructive handler threw or timed out, unless it threw `new OperationError({ ..., changed: "no" })`.

`formatMatrix(registry)` returns the operation by caller table as a Markdown table padded to line up in a terminal: one row per operation, one column per caller, each cell the tool or command name, `via <name>`, `catalog` or `excluded`. HTTP, UI and other callers reach an operation by its name, so their cells show it.

## MCP

```ts
createMcpServer(registry, {
  instructions?: string,
  /** `request` is undefined for stdio. MCP never sets `confirmedByPerson`. */
  context(request: Request | undefined): HostContext<App> | Promise<HostContext<App>>,
  /** Origins a browser may call `fetch` from besides the server's own. */
  origins?: string[],
  maxBytes?: number, // request body limit of `fetch`, default 4 MiB or more, see below, for every operation
}): {
  /** Streamable HTTP, stateless: one JSON-RPC message per POST, answered with JSON. */
  fetch(request: Request): Promise<Response>;
  /** One JSON-RPC message in, its response out (`undefined` for a notification), for tests and other transports. */
  handle(message: unknown, request?: Request): Promise<JsonRpcResponse | undefined>;
  /** Serves stdio: newline-delimited JSON-RPC on the given streams, or the process's stdin and stdout. */
  stdio(io?: { input: ReadableStream<Uint8Array>; output: WritableStream<Uint8Array> }): Promise<void>;
  /** Every tool the server can list, as surface entries for `checkInterfaces`. */
  surface(): SurfaceEntry[];
}
```

- Revisions: the current one, `2026-07-28`, and the two before it, `2025-11-25` and `2025-06-18`. A request whose `_meta` names `io.modelcontextprotocol/protocolVersion` is a `2026-07-28` request: it needs `_meta["io.modelcontextprotocol/clientCapabilities"]` (else `-32602`), and its methods are `server/discover`, `tools/list` and `tools/call`, each result with `resultType`. `server/discover` returns every version the server speaks as `supportedVersions`, its capabilities, the instructions, the server info under `_meta["io.modelcontextprotocol/serverInfo"]` with the registry's name and version, and `ttlMs: 0` with `cacheScope: "private"`, since the instructions name what this caller cannot see. A `2026-07-28` `tools/list` result carries `ttlMs: 0` and `cacheScope: "private"`, since the list depends on who asks. Any other version there gets `-32022` with the supported versions. A request without it uses `initialize` (which picks the client's version when it is one of the two, else `2025-11-25`), `notifications/initialized`, `ping`, `tools/list` and `tools/call`. None of the three revisions allows batches, so a batch gets `-32600`. Unknown methods get `-32601`, malformed requests `-32600`, unparsable JSON `-32700`. A throwing `context` or `allow` fails `tools/call` with `WHOCALLS_HOST_FAILED`, as on the other adapters, and `tools/list`, `initialize` and `server/discover` with `-32603`, without the error's message, a list or a remote read past its limit included. `ping` exists only before `2026-07-28`, which removed it with `initialize`.
- HTTP: `POST` only; `GET` and `DELETE` get 405, since the server offers no stream and keeps no session. A notification gets 202 with no body. An `Origin` that is neither the server's own nor in `origins` gets 403; a request without one passes. A `2026-07-28` request must repeat its version, method and, for `tools/call`, tool name in `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` (else 400 and `-32020`), and its errors use the revision's statuses: 404 for an unknown method and 400 otherwise, and 500 for an internal error, which is our choice: the specification gives `-32603` no status. An older request with an unknown `MCP-Protocol-Version` gets 400. The request's `signal` is the call's when the context gives none, since closing the stream cancels the request.
- HTTP body limit: `fetch` answers a body past `maxBytes` with 413 and a JSON-RPC error, `id: null` and `-32600`, when `content-length` says so, before reading, or when the body passes it while being read, which starts cancellation without waiting for it to finish or succeed. The id is null because it sits in the body that was not read. The code is `-32600` because the specification has none for size, keeps `-32020` to `-32099` for itself and tells new implementations not to use `-32000` to `-32019`. The default is 4 MiB, as in the official TypeScript SDK, above HTTP's 1 MiB because one endpoint carries every operation's input, base64 files included. When an operation with a tool or in the catalog has a larger `http.maxBytes`, the default is the largest of those plus 64 KiB for the message around the input, so an input its HTTP route takes also fits here. It is one limit for the whole server, since the operation's name is inside the body, and `http.maxBytes` never lowers it. The host's `maxBytes` replaces the default, lower or higher. The message tells the client to send less and names the option for the server's owner, who alone can raise it. `handle` gets a parsed message and stdio is a pipe from the process that started the server, so neither has a limit.
- stdio keeps the `initialize` state of its connection, runs requests side by side, answers a broken line with `-32700` and goes on. It is the only place `mcp.ts` loads Node (`node:stream`, `node:process`), lazily and only when no streams are given.
- On stdio, `notifications/cancelled` aborts the `ctx.signal` of the running request whose `id` is exactly `params.requestId`, so `1` and `"1"` differ, joined with the signal the host's `context` returns. A cancelled request gets no response, even when its handler finishes. One cancelled before its handler starts never runs it: see `WHOCALLS_CANCELLED` in the pipeline. An unknown, finished or malformed id is ignored, and so is `initialize`, and an id two running requests share, since either could be the wrong one. A handler that ignores the signal runs to its end, and a write stopped midway keeps what it already changed: the client is not told which. The end of the input cancels nothing: running calls finish and answer. Over HTTP the client closes the response instead, and `fetch` and `handle` do nothing with the notification.
- `tools/list` has one tool per operation with `mcp.tool` that `registry.list` returns for the context, so list and call agree. `name` and `title` come from the definition, `description` from the operation, `inputSchema` from Standard JSON Schema (target `draft-2020-12`), `annotations` from the kind: `title`, and `readOnlyHint: true` for a read, plus `openWorldHint` when the operation sets `openWorld`; MCP reads a missing one as `true`. Any other kind gets `readOnlyHint: false`, `idempotentHint: idempotent ?? false` and `destructiveHint: true`, unless it is a `write` with `additive: true`, which gets `destructiveHint: false`: the specification calls an update destructive unless it only adds, so a write that sets a value is destructive. `createMcpServer` throws an `OperationDefinitionError` for a tool or catalog operation whose input schema is not `type: "object"`. An operation with `output` has an `outputSchema` on its tool. A tool result's `structuredContent` is the whole `Result`, so the schema is `{ type: "object", oneOf: [success, failure] }`: the success branch has `output` set to the operation's output schema, and the failure branch has `failure`, so a strict client validates every result, errors included. The output schema's `$schema` is dropped and its `$defs` move to the root, where its `#/$defs/...` refs resolve. `describe_operation` returns the same `outputSchema`. A `longRunning` operation's description, in `tools/list` and `describe_operation`, ends with "It can take minutes: wait for its result instead of calling it again.", since a model that waits without an answer calls again. `toolOf(operation)` and `toolHints(operation)`, exported from `whocalls/mcp`, return the tool and the hints this server lists, so a hand-written server builds tools that pass the check. `toolOf` is typed as `McpTool` for an operation whose definition declares a tool and `McpTool | undefined` for any other.
- When at least one listed operation is `catalog: true`, `search_operations` (query, matched against names and summaries before `allow` runs for the matches; returns the names, kinds and summaries of those the caller may use), `describe_operation` (name; returns description and input schema) and `run_read_operation` (name and input) appear, and `run_write_operation` too when a listed catalog operation writes and the context is not read-only. `run_write_operation` is destructive unless every listed catalog write is additive. `run_read_operation` calls with `readOnly: true`, so the pipeline refuses anything that writes. The runners and `describe_operation` take only catalog operations listed for the context. A catalog operation `registry.denied` has gets `WHOCALLS_NOT_ALLOWED` with its `needs`, and any other name `WHOCALLS_NOT_IN_CATALOG`. A runner's refusal names the operation it was asked for in `Result.operation`, not the tool. The search tool's description names the groups the catalog covers.
- Instructions, in `initialize` and `server/discover`: the host's `instructions`, then, when `registry.denied` has tool or catalog operations for the context, a block `Not listed for this session:` with one line `- <tool>: needs <needs>.` each, a catalog operation as `<name> (catalog)`. `via` operations are left out, since their tool says nothing about them. With neither, there are no instructions.
- A `via` or excluded operation never appears, and its name or any unknown tool name gets `-32602 Unknown tool`.
- A call returns the `Result` as `structuredContent`, and as text `mcp.format(output)` when the tool or catalog entry has it, else the message, else the output as JSON. A failure adds `isError: true` and its text is `CODE: why`, `fix: ...` and `changed: no | unknown`, one per line. Invalid input is such a failure, so the model can correct it.
- `WHOCALLS_APPROVAL_REQUIRED` with an `approvalUrl` uses URL mode elicitation when the client declared `elicitation.url`: in `2026-07-28` an `input_required` result with an `elicitation/create` input request under the key `approval`, and in `2025-11-25` over stdio, where the server remembers the capability, the `-32042` error. The client retries after the person approves, and `approval.check` decides. A `2026-07-28` retry that carries `inputResponses` and is still unapproved, any other client, and stateless HTTP before `2026-07-28` get the `isError` result that carries the URL.
- With `readOnly` in the context, write tools are not listed and are refused when called.

## HTTP and the typed client

```ts
createHttpHandler(registry, {
  base?: string, // default "/operations"
  /** The host's context for this request. It cannot set `confirmedByPerson`. */
  context(request: Request): HostContext<App> | Promise<HostContext<App>>,
  /** Which of the registry's callers this request is. Without it, the `whocalls-caller` header decides between `ui` and `http`. */
  caller?(request: Request): Caller | Promise<Caller>,
  /** Origins a browser may call from besides the handler's own. */
  origins?: string[],
  maxBytes?: number, // request body limit, default 1 MiB; an operation's `http.maxBytes` replaces it for its route
}): { fetch(request: Request): Promise<Response>; surface(): SurfaceEntry[] };
failureStatus(code: string): number; // the handler's status for a failure code, 500 for a code it does not know
CALLER_HEADER: "whocalls-caller";
```

- `POST <base>/<name>` with the input as a JSON body and `content-type: application/json` runs `registry.call` and returns the `Result` as JSON, always, including for failures the adapter itself makes. The adapter checks no permission and never sets `confirmedByPerson`: approval comes from the registry's `approval.check`, never from the input or the request.
- Status by failure code: 200 ok, or the operation's `http.status`, 400 `WHOCALLS_INVALID_INPUT`, 403 `WHOCALLS_NOT_ALLOWED` and `WHOCALLS_READ_ONLY`, 404 `WHOCALLS_UNKNOWN_OPERATION` and `WHOCALLS_EXCLUDED`, 409 `WHOCALLS_APPROVAL_REQUIRED`, 499 `WHOCALLS_CANCELLED`, 504 `WHOCALLS_TIMEOUT`. A handler's own code gets the `status` its `OperationError` set, else 500, as does every other failure. The CLI exit code and the MCP result do not read `status`: a handler's code is exit code 1 and an `isError` result either way.
- An empty body is the input `{}`, as on MCP and the CLI.
- A browser request whose `Origin` is neither the handler's own nor in `origins` gets 403 `WHOCALLS_FORBIDDEN_ORIGIN`, on every method; a request without one passes. Together with the JSON content type, which a form or a no-cors fetch cannot send, this keeps another site from calling operations with a signed-in person's cookies.
- The adapter's own failures use the same `Result` shape: 400 `WHOCALLS_INVALID_JSON` for a body that is not JSON, 415 `WHOCALLS_UNSUPPORTED_MEDIA_TYPE` for a `POST` without `content-type: application/json`, 413 `WHOCALLS_BODY_TOO_LARGE` when `content-length` says more than `maxBytes`, before reading, or when the body passes it while being read, which starts cancellation without waiting for it to finish or succeed, 500 `WHOCALLS_HOST_FAILED`, 405 `WHOCALLS_METHOD_NOT_ALLOWED` with an `Allow` header (`POST` on an operation route, `GET` on the base), 404 `WHOCALLS_UNKNOWN_ROUTE` for a path outside `<base>`.
- `GET <base>` returns the `HttpManifest`: `registry.list(ctx)` for the request's context, so the manifest and `POST` agree on what the caller may use. The manifest has the registry's `name` and `version`. Each entry has kind, summary, description, the input's JSON Schema (`draft-2020-12`), the output's as `outputSchema` when the operation has `output`, and the definition's `idempotent`, `additive`, `openWorld`, `longRunning`, `http.maxBytes` (so remote MCP servers size their requests too), `mcp` and `cli` (without `format`) and `exclude` when set, and `approval: true` when `approval` is set, so another process can serve the operation. `denied` has the entries of `registry.denied(ctx)`, each with `needs`. `GET <base>?view=access` returns the same decisions as `HttpAccess`: only each entry's `name`, and `needs` for a denied one. `&operation=<name>` narrows that view to one operation and runs `allow` for it alone. A name the full view leaves out gives two empty lists, so the answer does not say whether the operation exists.
- A request with `whocalls-read-only: 1` is read-only, whatever the context says; it can only narrow, so any request may send it.
- The caller is what the host's `caller(request)` returns, such as `mcp` from a header its gateway signed. That caller's exclusions apply, and the `whocalls-caller` header is ignored, since any client can send it. Without `caller`, it is `http`, or `ui` when the request has `whocalls-caller: ui` and the registry serves `"ui"`; any other value is `http`.
- `surface()` has one entry per operation not excluded for `http`.

```ts
const client = createClient<typeof registry>({
  baseUrl: string,
  caller?: "ui" | "http",
  fetch?: typeof fetch,
  headers?: Headers | Record<string, string> | (() => Headers | Record<string, string> | Promise<...>),
});
await client.flags.set({ environment: "production", flag: "checkout", state: "off" }); // ResultOf<Output, "write">
await client.call("flags.set", input, { signal }); // `{ signal }` goes after the input of `client.flags.set` too
```

The client is a `Proxy`: property access builds the dotted name and a call posts to `<baseUrl>/<name>`. A segment with a hyphen is a property in brackets, `client["app-env"].set(input)`, and the route is the name as it is, `<baseUrl>/app-env.set`. There is no camelCase alias such as `client.appEnv.set`: a name has one spelling in the CLI, the routes, the client and the scan, so a search for it finds every use. `caller: "ui"` sends `whocalls-caller: ui`. `fetch` defaults to the global one and `headers` are sent on every call; a function runs before each call, for a token that rotates. It returns the server's `Result` for every status. The client and the remote registry check the operation name, `ok`, `changed` and `durationMs`. A failure needs a code and a reason. Its operation can be empty when the handler refuses the request before routing it. A success can omit `output` when the handler returns `undefined`. A malformed reply or a result for another operation gives `WHOCALLS_BAD_RESPONSE`, with the HTTP status in `why` and as `status` (502 for a 2xx or 3xx), and `changed: "unknown"`, since the client does not know the operation's kind. It throws only when `fetch` does, an aborted `signal` included. Types come from the registry type only (`OperationName`, `OperationInput`, `OperationOutput`), so a UI imports the registry as a type and ships none of its code. `call` and `then` are reserved: an operation whose first segment is `call` is reachable only through `client.call(name, input)`, and `then` is undefined on the client and on every branch, so `await` and an async function that returns the client do not take it for a promise.

## Remote registries

```ts
fetchManifest({ baseUrl, fetch?, headers?: Headers | Record<string, string> }): Promise<HttpManifest>;
createRemoteRegistry<App = undefined>({
  manifest: HttpManifest,
  baseUrl: string,
  callers: Caller[], // the interfaces this process serves
  fetch?: typeof fetch,
  headers?(request: { ctx: CallContext<App>; call?: { operation; input; inputHash } }): Headers | Record<string, string> | Promise<...>,
  timeoutMs?: number, // 30000, for a call and for an access read
}): Registry<App>;
```

- `operations` are the manifest's `operations` and `denied`, as definitions the adapters serve: the fields the manifest carries, an input whose JSON Schema is the manifest's and whose `validate` passes the value on, `approval: "person"` for `approval: true`, and a `run` that throws, since nothing runs here. `options` is the manifest's name and version and the given `callers`. No definition rule runs here; the app's registry checked them.
- `call` answers an unknown name with `WHOCALLS_UNKNOWN_OPERATION` and an operation excluded for `ctx.caller`, `via` included, with `WHOCALLS_EXCLUDED`, without a request, since the app sees the caller `http`. Otherwise it posts the input as it is to `<base>/<name>` with `headers({ ctx, call })`, `whocalls-read-only: 1` when `ctx.readOnly`, and `ctx.signal` joined with `ctx.timeoutMs`, else `timeoutMs`, which a `longRunning` operation skips. A body that is a `Result` is returned as it is, whatever the status, so a 202 is a success. An entry with `outputSchema` becomes an operation with that `output`. A fetch that throws gives `WHOCALLS_REMOTE_FAILED`, without the error's text, or `WHOCALLS_TIMEOUT` past the limit; a body that is not a `Result` gives `WHOCALLS_BAD_RESPONSE`, as in the client. These are `changed: "unknown"` for a write, since the request may have reached the handler.
- `call.inputHash` is `inputHash` over the input as sent, so a proof signed over it matches the app's `ApprovalRequest` when validation keeps the input as it is. `confirmedByPerson` is never sent: the `headers` function turns it into a proof the app's `approval.check` verifies.
- `list` and `denied` read `GET <base>?view=access` with `headers({ ctx })` for each call and keep the entries this process has an operation for and serves to `ctx.caller`. The access check before an MCP catalog call or description adds `&operation=<name>` and reads its answer by name, since `operation` only narrows the view. An access read has a limit that covers its whole body, joined with `ctx.signal`: `ctx.timeoutMs`, else `timeoutMs`, before a `longRunning` operation too, since only its handler takes long. A catalog call can therefore wait for the limit twice, once for the check and once for its answer. Past the limit the read throws an `OperationError` with `WHOCALLS_TIMEOUT`, which a catalog tool, CLI help and the HTTP manifest report as it is, with `changed: "no"`: the call was never sent. The CLI's `--timeout` bounds a call, so help keeps `timeoutMs`. An access read that is not 2xx, or that loses its connection, throws, which the adapters treat as a throwing host.
- Access and manifest reads stop waiting at their deadline even if preparing headers stalls or a custom `fetch` ignores cancellation. They cancel the response stream on timeout. Their timeout messages omit the configured URL because it may contain a secret.
- `fetchManifest` throws the same `WHOCALLS_TIMEOUT` when 30 seconds pass with nothing received: the wait starts again when the headers arrive and with each chunk of the body. Its total time has no limit, since a manifest can be over 1 MB and a slow link is not a hang, so a remote that keeps sending a little at a time is read to its end, however long that takes. An access read is small and a call waits on it, so its limit is on the total.
- The functions of a definition stay in the app: `mcp.format`, `cli.format`, `readOnlyWhen`, `allow`, `approval`, `report` and `run`.

## CLI

```ts
type HostFlag = { type: "string"; description: string; placeholder?: string } | { type: "boolean"; description: string };
type HostFlagValues<Flags> = { [Name in keyof Flags]?: boolean | string }; // boolean for a boolean flag, string for a string one

createCli(registry, {
  flags?: Flags extends Record<string, HostFlag>, // the host's own flags, such as `--url`
  context(flags: HostFlagValues<Flags>): HostContext<App> | Promise<HostContext<App>>,
  approvalMessage?(prompt: { operation: Operation<App>; input: Record<string, unknown>; flags: HostFlagValues<Flags>; app: App }): string,
  groups?: Record<string, string>, // the help's description of a group: `{ flags: "Find and set flags." }`
  cwd?: string, // where `--input @file` resolves; the process's by default
  mcp?: { stdio(): Promise<void> }, // the MCP server `mytool mcp` serves; `createMcpServer`'s result fits
  io?: Partial<Io>, // readerly's: env, stdout, stderr, stdin, now. Tests pass fakes, with `isTTY` on the streams.
}): {
  run(argv: string[]): Promise<number>; // exit code
  matches(argv: string[]): boolean; // whether `run` would take these words as one of its commands or groups
  surface(): SurfaceEntry[]; // one command per operation the CLI serves
}
```

- The command is the name's segments (`flags.set` → `mytool flags set`, `app-env.set` → `mytool app-env set`), or `cli.command`. Command words lead the line, then the flags.
- Flags come from the input's JSON Schema: one `--kebab-case` flag per top-level property; booleans take no value and have `--no-`; an `enum` or `const` flag takes one of its values; arrays repeat, and a comma is part of the value; objects and anything else take JSON. A type that admits `null` takes the word `null` for null, and its help says so when a string is admitted too. A union of scalars tries its types in order, but keeps the word as text when one of them is a string. A root `anyOf` or `oneOf` of objects gives one flag per property of any of them, required when every object requires it, and JSON when the objects disagree on its type. `cli.positional` names properties filled by position; one that names no input property throws in `createCli`. The words fill the required positionals first, then the optional ones in order, skipping any the flags or `--input` already gave, so `[project] <key>` takes one word as the key; more words than open positionals is a usage error. `--input <json | @file | ->` passes the whole input, `@file` resolved against `cwd`, and flags override it. A property whose flag would be a global flag, or one of readerly's (`--format`, `--max-chars`, `--full`, `--verbose`, `--quiet`, `--color`, `--non-interactive`), throws in `createCli`.
- Global flags: `--help`, `--version`, `--json`, `--yes`, `--read-only`, `--input`, `--timeout <ms>`. Argument parsing uses `node:util` `parseArgs`. The booleans may come before the command words too.
- `--timeout <ms>` takes a whole number from 1 to 2147483647 and becomes the call's `timeoutMs`: it replaces the operation's and the registry's limit, longer or shorter, and bounds a `longRunning` operation too. The permission check before the handler gets as long. Past it the call fails with `WHOCALLS_TIMEOUT`.
- Host flags are string or boolean, appear under the help's flags, and go typed to `context` and `approvalMessage`. They are accepted before the command words and after them. An input property with the same flag wins after the command words, and the host flag's help says to put it before them. A host flag named as a global flag, or one of readerly's, throws `OperationDefinitionError` in `createCli`. Any other flag before the command words is an unknown flag.
- `matches(argv)` reads the leading words and flags as `run` does, so a bigger CLI can hand it only its own commands. A one-word command (`cli.command: ["whoami"]`) works, and so does a command whose words are also a group's.
- `--version` prints the registry's `version`.
- `mytool --help` lists the commands grouped by their first segment, with summaries and the group's text from `groups`, and the one-word commands under `Commands:`. It lists what `registry.list` returns for the CLI's context, with `--read-only` applied, as `tools/list` and the manifest do. `mytool flags` lists one group and runs `allow` for that group only, unless an operation in it sets `cli.default`: then `mytool flags` runs that operation, `mytool flags --help` lists the group with it marked `(default)`, and a word after the group that is not one of the default's positionals is an unknown command. The default's `--help` shows both usages, and `surface()` has an entry for the group too. `mytool flags set --help` prints the description, the kind and each flag with its schema description, type, whether it is required and its default. An unknown command or flag fails with exit code 2 and the nearest name. When the words are a command without its first word and that word is the program name, as `flags find` for `flags flags find`, the fix is that whole command line instead.
- Output goes through readerly's `createOut`: a person at a terminal reads `cli.format(output)`, else the message, else the output as JSON, and, for a write, `changed:`; an agent reads readerly's compact record. `--json`, and a pipe, print the full `Result`, and for a failure before any call `{ ok: false, failure }`. A failure prints `why` on the first line, then `fix`, and sets a non-zero exit code: 2 for usage and invalid input, 1 otherwise. A success exits with `cli.exitCode(output)`, else 0.
- The CLI asks a person for a destructive operation whose input is valid and that is not a dry run (`readOnlyWhen` true); invalid input shows its issues with exit code 2 and asks nothing. It also asks for an operation the registry answers with `WHOCALLS_APPROVAL_REQUIRED` and `changed: "no"`: it calls, and on that failure asks and calls again with `confirmedByPerson`. A failure with `changed: "unknown"` came from a nested `ctx.call` after the outer handler did its work, so the CLI shows it and does not call again. It asks through `out.confirm` when a person is at a terminal, with `approvalMessage`'s text or `Run <command>?`, and the answer, or `--yes`, sets `confirmedByPerson`. Without a terminal, `--yes` sets it unless readerly detects an agent, so a script a person wrote can approve and an agent cannot. Otherwise nothing runs and the failure is `WHOCALLS_APPROVAL_REQUIRED` with a `fix` that says how to run it. Read-only mode never asks.
- A `longRunning` operation's help says "It can take minutes.", and in text output a progress line on stderr says so once the call passes two seconds.
- `mytool mcp` serves the registry over stdio when the registry serves `"mcp"` and `createCli` got `mcp`. `--help` and `--version` answer without starting stdio, and unknown flags or extra arguments fail with exit code 2. It is not in `surface()`: it reaches no operation.

## Check

```ts
checkInterfaces(registry, surfaces: Partial<Record<Caller, SurfaceEntry[]>>, options?): { problems: Problem[]; matrix: string };

type SurfaceEntry = (
  | { operations: string[] } // a tool, a command, a route or a UI action, and what it reaches
  | { only: string }         // lives on this interface alone, with the reason
) & { id: string; tool?: McpTool }; // `tool`: the MCP tool behind the entry, for the shape checks

interface Problem {
  code: string;
  severity: "error" | "warning";
  caller: Caller; // the adapter's name for checkBoundary
  operation?: string;
  entry?: string;
  why: string;
  fix: string;
}
```

Surface helpers turn what an interface serves into entries: `server.surface()`, `cli.surface()` and `http.surface()` from the adapters; for interfaces written by hand, `mcpSurface(registry, tools)` from a `tools/list` result, `cliSurface(commands)` and `httpSurface(manifest)` from `GET <base>`; and `uiSurface(scan)` from `scanClientCalls`. `mcpSurface` makes the reachability rules below concrete: a tool reaches its operation and every operation whose `via` names it, `run_read_operation` and `run_write_operation` reach the catalog operations of their kind, and `search_operations` and `describe_operation` are `only` entries. `uiSurface` makes one action per file, since the scan cannot tell actions in one file apart. The input shapes (`McpTool`, `CliCommand`, `HttpManifest`, `ClientScan`) live in `src/interfaces.ts` so the adapters produce exactly what the check reads.

Problems, each with a `code`, the operation or entry it names and a `fix`:

- `MISSING`: an operation is neither reachable nor excluded on a served caller. Reachable on MCP means its tool is listed, the tool of its `via` target is listed, or the catalog tools are listed and it is `catalog: true`.
- `EXCLUDED_BUT_SERVED`: an interface serves an operation the registry excludes for it.
- `UNKNOWN_ENTRY`: an interface serves a tool, command, route or action that maps to no operation and has no `only` reason.
- `UNKNOWN_OPERATION`: an entry names an operation the registry does not have.
- `NO_SURFACE`: the registry serves a caller and the check received no surface for it.
- `MULTI_OPERATION_ACTION` (warning): a UI action reaches several write or destructive operations, which suggests a missing job. Reads beside one write are a page showing what it changes.
- MCP shape: `MCP_HINT_MISMATCH` for hints that disagree with the mapping under MCP (the kind, `idempotent`, `additive` and `openWorld`), read with the specification's defaults (`destructiveHint` true, `idempotentHint` false and `openWorldHint` true when absent); `MCP_OUTPUT_SCHEMA_MISMATCH` for a tool whose `outputSchema` is missing or differs, compared as JSON with sorted keys, from the one `toolOf` makes for an operation with `output`; a tool of an operation without `output` is not compared; `MCP_UNDESCRIBED_PROPERTY` (warning) for a top-level input property without a description; `MCP_TOO_MANY_TOOLS` (warning) past 30 tools. `options.mcpToolList` takes a function such as is-mcp-ok's `checkMcpToolList` and adds its error and warn findings with their own codes; info findings are dropped.

`checkBoundary(registry, adapters, { denied, operations? })` calls each write and destructive operation through each given adapter in memory with the `denied` context and with no approval grant, and reports any call whose handler ran as `HANDLER_RAN`. An adapter is `{ name, call(registry, operation, input, ctx) => Promise<Result> }`: it builds itself on the `registry` it gets and makes one call, and `ctx` lacks `caller` because the adapter sets it. `operations` maps an operation name to a valid input, so the call gets past validation to `allow`; others get `{}`, and a call that still fails validation is `NOT_REACHED` (warning). That registry is a copy `checkBoundary` makes with `createRegistry` from the same operations and options: each write and destructive handler is a probe that records and throws, `approval.check` refuses, and `onCall` is left out, so nothing is written or audited. The registry passed in is never changed, so requests that use it meanwhile run as usual.

## Vite

```ts
scanClientCalls({ root, include?: string[], client?: string[] }): ClientScan
whocallsUi({ root?, include?, client?, output? }): VitePlugin
```

`scanClientCalls` reads source text, no parser. `include` lists directories under `root`, read recursively (default `["src"]`); it takes `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.vue` and `.svelte` files and skips `node_modules`, `dist` and `.git`. `client` is the identifiers the typed client is held in (default `["client"]`). The result maps each file, relative to `root`, to the sorted operation names it calls. A file with no call is left out.

It recognises two patterns on a client identifier that is not itself a property of something else (`this.client` is fine, `myclient` is not):

- a member chain of at least two segments followed by a call, across line breaks and with `?.`, where a segment is `.name` or a quoted kebab-case segment in brackets: `client.flags.set(…)` is `flags.set`, `client["app-env"].set(…)` is `app-env.set`;
- `client.call("flags.set", …)` with a quoted literal name.

It does not see a name built at run time, a client passed around under another identifier, a hand-written `fetch`, or an operation reached through a helper in another file. It counts calls inside comments and cannot tell actions in one file apart. Anything it reads that is not an operation, such as `client.value.toString()`, shows up as `UNKNOWN_OPERATION` in the check, which is the cue to rename the client or the object.

`whocallsUi` is a Vite plugin typed structurally, so `vite` is not a dependency. In a build (`apply: "build"`) it runs the scan at `buildStart` with the project root and writes the `ClientScan` as JSON to `output` (default `.whocalls/ui.json`), for `uiSurface` in the test.
