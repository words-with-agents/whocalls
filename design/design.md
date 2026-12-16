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
- Web platform only in the core, `mcp`, `http` and `client` (`Request`, `Response`, `crypto.subtle`, `AbortSignal`), so they run on Node, Workers and the browser. `cli`, `bin` and `vite` use Node.

## Modules

| Subpath | File | What it holds |
| --- | --- | --- |
| `whocalls` | `src/index.ts` | `defineOperation`, `createRegistry`, result and failure types, `unchanged`, `OperationError`, `formatMatrix` |
| `whocalls/mcp` | `src/mcp.ts` | `createMcpServer` |
| `whocalls/http` | `src/http.ts` | `createHttpHandler` |
| `whocalls/client` | `src/client.ts` | `createClient` |
| `whocalls/cli` | `src/cli.ts` | `createCli` |
| `whocalls/check` | `src/check.ts` | `checkInterfaces`, `checkBoundary`, the surface helpers |
| `whocalls/vite` | `src/vite.ts` | `scanClientCalls`, `whocallsUi` Vite plugin |
| bin `whocalls` | `src/bin.ts` | prints the operation by caller matrix of a registry module |

## Core

```ts
type Kind = "read" | "write" | "destructive";
type Caller = "cli" | "mcp" | "http" | "ui" | (string & {});

/** `Input` is what the handler gets after validation, `Accepts` what a caller sends, which differs when the schema has defaults. */
interface OperationDefinition<App, Input, Output, Accepts = Input> {
  /** Lowercase segments of letters and digits, each starting with a letter, joined by dots: `flags.set`, `teams.members.invite`. At least two segments. */
  name: string;
  kind: Kind;
  /** One line for lists: CLI command tables, the MCP catalog search. Defaults to the first sentence of `description`. */
  summary?: string;
  /** When to use it, its side effects and when it declines. CLI `--help` and the MCP tool description. */
  description: string;
  input: StandardSchemaV1<Accepts, Input> & StandardJSONSchemaV1<Accepts, Input>;
  run(input: Input, ctx: RunContext<App>): Output | Promise<Output>;
  /** One sentence on what happened, for people and models. Required for write and destructive. */
  report?(output: Output, input: Input): string;
  /** Called with no input to list, with the input to call. Return `true`, or what the caller lacks. */
  allow?(ctx: CallContext<App>, input?: Input): true | { needs: string };
  /** `"person"`, or a predicate on the input, for operations a person must approve outside the model. */
  approval?: "person" | ((input: Input) => boolean);
  /** A call with this input writes nothing, such as a dry run. */
  readOnlyWhen?(input: Input): boolean;
  idempotent?: boolean;
  timeoutMs?: number;
  mcp?: { tool: string; title: string } | { via: string } | { catalog: true };
  cli?: { command?: string[]; positional?: string[] };
  /** Reason per caller that does not get this operation. */
  exclude?: Partial<Record<Caller, string>>;
}

/** An `Operation` is its definition with `summary` filled in and `name` kept as a literal type. */
function defineOperation<App = unknown>(): <const Name extends string, Input, Output, Accepts = Input>(
  definition: OperationDefinition<App, Input, Output, Accepts> & { name: Name },
) => Operation<App, Input, Output, Name, Accepts>;

interface RegistryOptions<App> {
  /** The tool's name: the CLI binary, the MCP server name. */
  name: string;
  /** The interfaces this tool serves. An operation must be reachable or excluded on each. */
  callers: Caller[];
  /** Runs before every operation's own `allow`. */
  allow?(ctx: CallContext<App>, operation: Operation<App>): true | { needs: string };
  approval?: {
    /** True when a person approved this exact request. The host stores and consumes grants. */
    check(request: ApprovalRequest<App>): boolean | Promise<boolean>;
    /** Where a signed-in person approves it. Returned in the failure, and by MCP as URL elicitation. */
    url?(request: ApprovalRequest<App>): string | Promise<string>;
  };
  /** Called after every call, for usage counts and audit (whoacted). Errors here are swallowed. */
  onCall?(event: CallEvent): void | Promise<void>;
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
}

// What the typed client reads from `typeof registry`.
type OperationName<R>;                // "flags.find" | "flags.set" | ...
type OperationInput<R, Name>;         // what a caller sends, before validation
type OperationOutput<R, Name>;        // the handler's output
```

`onCall` is awaited, so an audit write lands before the caller gets its result, and it receives nested calls too, with `parent` set.

`createRegistry` throws an `OperationDefinitionError` naming the operation when:

- a name is malformed or duplicated, or two operations claim one MCP tool name or one CLI command;
- `description` is empty, or a write or destructive operation has no `report`;
- an operation has neither an `mcp` entry nor `exclude.mcp` while `callers` includes `"mcp"`, or has both;
- `mcp.tool` is not snake case or is one of the four catalog tool names, `mcp.via` names a missing operation, an operation that is not a `tool`, or one whose kind is weaker than the covered operation (`read` < `write` < `destructive`);
- an `exclude` reason is empty, or names a caller the registry does not serve;
- an operation has `approval` and the registry has no `approval.check`;
- an input schema lacks `~standard.validate` or `~standard.jsonSchema`.

The MCP rules apply only when `callers` includes `"mcp"`, and the CLI command clash only among operations served to `"cli"`, so one operation list can feed registries that serve different callers.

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
}

interface RunContext<App> extends CallContext<App> {
  signal: AbortSignal;
  /** Runs another operation through the same pipeline and context, and returns its output or throws its failure. */
  call<Output, Accepts>(operation: Operation<App, unknown, Output, string, Accepts>, input: Accepts): Promise<Output>;
  call(name: string, input: unknown): Promise<unknown>;
}

registry.call(name: string, input: unknown, ctx: CallContext<App>): Promise<Result>;
registry.list(ctx: CallContext<App>): Operation<App>[]; // served to ctx.caller, allowed, and under readOnly only reads and operations with readOnlyWhen
registry.get(name: string): Operation<App> | undefined;
registry.operations: readonly Operation<App>[];
registry.options: RegistryOptions<App>;
```

Operations are defined before the registry, so `ctx.call` is typed when it gets the operation itself and untyped when it gets a name. It throws an `OperationError` carrying the nested failure without `changed`, so a write handler that lets it through reports `unknown`.

The pipeline, in order. The first failing step returns its failure.

1. Find the operation: `WHOCALLS_UNKNOWN_OPERATION`. The fix lists the closest names.
2. Excluded for `ctx.caller`: `WHOCALLS_EXCLUDED`, with the reason as `why`. An `mcp: { via }` operation counts as excluded for `"mcp"`, with a reason that names its `via`. A nested `ctx.call` skips this step, because `via` and jobs reach operations their caller cannot call directly.
3. Validate the input: `WHOCALLS_INVALID_INPUT`, with every issue and its path.
4. Read-only: `WHOCALLS_READ_ONLY`.
5. `allow` of the registry, then of the operation: `WHOCALLS_NOT_ALLOWED`, with `needs`.
6. Approval, when `approval` is `"person"` or its predicate returns true, unless `ctx.confirmedByPerson`: `approval.check({ operation, inputHash, input, ctx })`. False gives `WHOCALLS_APPROVAL_REQUIRED` with `approvalUrl` when `approval.url` exists. `inputHash` is the SHA-256, in hex, of the operation name, a line break, and the validated input as `JSON.stringify` with every object's keys sorted.
7. Run, with `ctx.signal` joined with the timeout. A timeout gives `WHOCALLS_TIMEOUT` with the elapsed time and the limit. Any other throw gives `WHOCALLS_FAILED`, or the thrown `OperationError`'s own code, why and fix.
8. Report: `report(output, input)` becomes `message`.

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
}
```

`changed` for a success is `"no"` for a read, a `readOnlyWhen` call, or a handler that returned `unchanged(output, message)`, and `"yes"` otherwise. For a failure it is `"no"` when the handler never started, the kind is `read` or `readOnlyWhen` was true, and `"unknown"` when a write or destructive handler threw or timed out, unless it threw `new OperationError({ ..., changed: "no" })`.

`formatMatrix(registry)` returns the operation by caller table as a Markdown table padded to line up in a terminal: one row per operation, one column per caller, each cell the tool or command name, `via <name>`, `catalog` or `excluded`. HTTP, UI and other callers reach an operation by its name, so their cells show it.

## MCP

```ts
createMcpServer(registry, {
  version: string,
  instructions?: string,
  /** `request` is undefined for stdio. MCP never sets `confirmedByPerson`. */
  context(request: Request | undefined): Omit<CallContext<App>, "caller" | "confirmedByPerson"> | Promise<...>,
  /** Origins a browser may call `fetch` from besides the server's own. */
  origins?: string[],
}): {
  /** Streamable HTTP, stateless: one JSON-RPC message per POST, answered with JSON. */
  fetch(request: Request): Promise<Response>;
  /** One JSON-RPC message in, its response out (`undefined` for a notification), for tests and other transports. */
  handle(message: unknown, request?: Request): Promise<JsonRpcResponse | undefined>;
  /** Serves stdio: newline-delimited JSON-RPC on the given streams, or the process's stdin and stdout. */
  stdio(io?: { input: ReadableStream<Uint8Array>; output: WritableStream<Uint8Array> }): Promise<void>;
  /** The `tools/list` result for the context of `request`, or the stdio context. */
  listTools(request?: Request): Promise<McpTool[]>;
}
```

- Revisions: the current one, `2026-07-28`, and the two before it, `2025-11-25` and `2025-06-18`. A request whose `_meta` names `io.modelcontextprotocol/protocolVersion` is a `2026-07-28` request: it needs `_meta["io.modelcontextprotocol/clientCapabilities"]` (else `-32602`), and its methods are `server/discover`, `tools/list` and `tools/call`, each result with `resultType`. Any other version there gets `-32022` with the supported versions. A request without it uses `initialize` (which picks the client's version when it is one of the two, else `2025-11-25`), `notifications/initialized`, `ping`, `tools/list` and `tools/call`. None of the three revisions allows batches, so a batch gets `-32600`. Unknown methods get `-32601`, malformed requests `-32600`, unparsable JSON `-32700`, a throwing `context` or `allow` `-32603` without its message.
- HTTP: `POST` only; `GET` and `DELETE` get 405, since the server offers no stream and keeps no session. A notification gets 202 with no body. An `Origin` that is neither the server's own nor in `origins` gets 403; a request without one passes. A `2026-07-28` request must repeat its version, method and, for `tools/call`, tool name in `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` (else 400 and `-32020`), and its errors use the revision's statuses: 404 for an unknown method, 500 for an internal error, 400 otherwise. An older request with an unknown `MCP-Protocol-Version` gets 400. The request's `signal` is the call's when the context gives none, since closing the stream cancels the request.
- stdio keeps the `initialize` state of its connection, runs requests side by side, answers a broken line with `-32700` and goes on. It is the only place `mcp.ts` loads Node (`node:stream`, `node:process`), lazily and only when no streams are given.
- `tools/list` has one tool per operation with `mcp.tool` that `registry.list` returns for the context, so list and call agree. `name` and `title` come from the definition, `description` from the operation, `inputSchema` from Standard JSON Schema (target `draft-2020-12`), `annotations` from the kind: `title`, `readOnlyHint`, and for writes `destructiveHint` and `idempotentHint`. `createMcpServer` throws an `OperationDefinitionError` for a tool or catalog operation whose input schema is not `type: "object"`. Operations declare no output schema, so tools have no `outputSchema`.
- When at least one listed operation is `catalog: true`, `search_operations` (query, matched against names and summaries; returns names, kinds and summaries), `describe_operation` (name; returns description and input schema) and `run_read_operation` (name and input) appear, and `run_write_operation` too when a listed catalog operation writes and the context is not read-only. `run_read_operation` calls with `readOnly: true`, so the pipeline refuses anything that writes. The runners and `describe_operation` take only catalog operations listed for the context, and answer any other name with `WHOCALLS_NOT_IN_CATALOG`. The search tool's description names the groups the catalog covers.
- A `via` or excluded operation never appears, and its name or any unknown tool name gets `-32602 Unknown tool`.
- A call returns the `Result` as `structuredContent`, and as text the message, or the output as JSON when there is none. A failure adds `isError: true` and its text is `CODE: why`, `fix: ...` and `changed: no | unknown`, one per line. Invalid input is such a failure, so the model can correct it.
- `WHOCALLS_APPROVAL_REQUIRED` with an `approvalUrl` uses URL mode elicitation when the client declared `elicitation.url`: in `2026-07-28` an `input_required` result with an `elicitation/create` input request under the key `approval`, and in `2025-11-25` over stdio, where the server remembers the capability, the `-32042` error. The client retries after the person approves, and `approval.check` decides. A `2026-07-28` retry that carries `inputResponses` and is still unapproved, any other client, and stateless HTTP before `2026-07-28` get the `isError` result that carries the URL.
- With `readOnly` in the context, write tools are not listed and are refused when called.

## HTTP and the typed client

```ts
createHttpHandler(registry, {
  base?: string, // default "/operations"
  context(request: Request): Omit<CallContext<App>, "caller"> | Promise<...>,
  caller?: (request: Request) => Caller, // default "http"; a UI sends `whocalls-caller: ui`
  maxBytes?: number,
}): (request: Request) => Promise<Response>;
```

- `POST <base>/<name>` with the input as a JSON body returns the `Result` as JSON. Status: 200 ok, 400 invalid input, 403 not allowed or read-only, 404 unknown or excluded, 409 approval required, 504 timeout, 500 failed.
- `GET <base>` returns the manifest: each operation the caller may use, with kind, summary, description and input schema.
- The handler honours `whocalls-caller: ui` only when the registry serves `"ui"`.

```ts
const client = createClient<typeof registry>({ url, caller?: "ui" | "http", fetch?, headers? });
await client.flags.set({ environment: "production", flag: "checkout", state: "off" }); // Result<Output>
await client.call("flags.set", input);
```

The client is a `Proxy`: property access builds the dotted name. Types come from the registry type only, so a UI imports the registry as a type and ships none of its code.

## CLI

```ts
createCli(registry, {
  version: string,
  context(): Omit<CallContext<App>, "caller" | "confirmedByPerson"> | Promise<...>,
  io?: Io, // readerly's
}): {
  run(argv: string[]): Promise<number>; // exit code
  commands(): { command: string[]; operation: string }[];
}
```

- The command is the name's segments (`flags.set` → `mytool flags set`), or `cli.command`.
- Flags come from the input's JSON Schema: one `--kebab-case` flag per top-level property; booleans take no value and have `--no-`; arrays repeat; nested objects take JSON. `cli.positional` names properties filled by position. `--input <json | @file | ->` passes the whole input.
- Global flags: `--help`, `--version`, `--json`, `--yes`, `--read-only`. Argument parsing uses `node:util` `parseArgs`.
- `mytool --help` lists the commands with summaries. `mytool flags set --help` prints the description and each flag with its schema description, type and default.
- Output goes through readerly's `createOut`: the message for a person, a compact record for an agent, the full `Result` for `--json`. A failure prints `why` on the first line, then `fix`, and sets a non-zero exit code: 2 for usage and invalid input, 1 otherwise.
- A destructive operation, or one that needs approval, asks through `out.confirm`. A person in a terminal who agrees sets `confirmedByPerson`. `--yes` sets it for scripts a person wrote. An agent reader gets the `next:` line readerly prints and nothing runs.
- `mytool mcp` serves the registry over stdio when the registry serves `"mcp"`.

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

Surface helpers turn what an interface serves into entries: `mcpSurface(registry, tools)` from a `tools/list` result, `cliSurface(cli.commands())`, `httpSurface(manifest)` from `GET <base>`, `uiSurface(scan)` from `scanClientCalls`. `mcpSurface` makes the reachability rules below concrete: a tool reaches its operation and every operation whose `via` names it, `run_read_operation` and `run_write_operation` reach the catalog operations of their kind, and `search_operations` and `describe_operation` are `only` entries. `uiSurface` makes one action per file, since the scan cannot tell actions in one file apart. The input shapes (`McpTool`, `CliCommand`, `HttpManifest`, `ClientScan`) live in `src/interfaces.ts` so the adapters produce exactly what the check reads.

Problems, each with a `code`, the operation or entry it names and a `fix`:

- `MISSING`: an operation is neither reachable nor excluded on a served caller. Reachable on MCP means its tool is listed, the tool of its `via` target is listed, or the catalog tools are listed and it is `catalog: true`.
- `EXCLUDED_BUT_SERVED`: an interface serves an operation the registry excludes for it.
- `UNKNOWN_ENTRY`: an interface serves a tool, command, route or action that maps to no operation and has no `only` reason.
- `UNKNOWN_OPERATION`: an entry names an operation the registry does not have.
- `NO_SURFACE`: the registry serves a caller and the check received no surface for it.
- `MULTI_OPERATION_ACTION` (warning): a UI action reaches several write or destructive operations, which suggests a missing job. Reads beside one write are a page showing what it changes.
- MCP shape: `MCP_HINT_MISMATCH` for hints that disagree with the kind or `idempotent`, read with the specification's defaults (`destructiveHint` true when absent); `MCP_UNDESCRIBED_PROPERTY` (warning) for a top-level input property without a description; `MCP_TOO_MANY_TOOLS` (warning) past 30 tools. `options.mcpToolList` takes a function such as is-mcp-ok's `checkMcpToolList` and adds its error and warn findings with their own codes; info findings are dropped.

`checkBoundary(registry, adapters, { denied, operations? })` calls each write and destructive operation through each given adapter in memory with the `denied` context and with no approval grant, and reports any call whose handler ran as `HANDLER_RAN`. An adapter is `{ name, call(operation, input, ctx) => Promise<Result> }`, where `ctx` lacks `caller` because the adapter sets it. `operations` maps an operation name to a valid input, so the call gets past validation to `allow`; others get `{}`, and a call that still fails validation is `NOT_REACHED` (warning). For the duration it swaps each handler for a probe that records and throws, and `approval.check` for one that refuses, then restores both, so nothing is written.

## Vite

`scanClientCalls(files, { client?: string[] })` reads source text and returns, per file, the operations called through the typed client: `client.flags.set(` and `client.call("flags.set"`. The default client identifiers are `client` and `whocalls`. It is a text scan: it does not see a hand-written `fetch` or a name built at run time.

`whocallsUi({ include, client?, output? })` is a Vite plugin that runs the scan over the modules of a build and writes the result as JSON, for `uiSurface` in the test.
