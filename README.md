# whocalls

Serve one list of operations across a CLI, MCP server, HTTP API and UI client, catching omissions.

- One registry shares validation, permissions and approval.
- Your host handles authentication, server mounting and OpenAPI (the manifest is not OpenAPI).

This ESM package (`whocalls/package.json`) is `0.1.0` (minor releases can break the API) for Node.js `22.12.0+` (tested on Node 24). Its sole direct runtime dependency is [readerly](https://github.com/words-with-agents/readerly) for CLI printing. See [design/design.md](design/design.md).

## Call one operation

Start an npm project with `"type": "module"` in `package.json`.

1. Install `whocalls` and Valibot.

```sh
npm install whocalls valibot @valibot/to-json-schema
```

2. Save `first-output.mjs`. An operation pairs a [Standard Schema](https://standardschema.dev) validator with Standard JSON Schema support (such as Valibot plus `@valibot/to-json-schema`) and a handler. A registry needs `name`, `version` and `callers`. Each call passes `CallContext` (`caller` and `app`, plus optional `user`, `actor`, `signal`, `readOnly`, `timeoutMs` and `confirmedByPerson`).

```js
import { createRegistry, defineOperation } from "whocalls";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

const find = defineOperation()({
  name: "flags.find",
  kind: "read",
  description: "Find flags by name.",
  input: toStandardJsonSchema(v.object({ query: v.string() })),
  run: ({ query }) => ["checkout", "dark-mode"].filter((flag) => flag.includes(query)),
});
const registry = createRegistry([find], { name: "acme", version: "1.0.0", callers: ["cli"] });
const result = await registry.call(
  "flags.find",
  { query: "dark" },
  { caller: "cli", app: undefined },
);
console.log(result.ok ? result.output.join(", ") : result.failure.why);
```

3. Run it.

```sh
node first-output.mjs
```

4. Check the output.

```text [Output]
dark-mode
```

Next: [Define the flag operations](#define-the-flag-operations) for a shared registry, or [Build a CLI](#build-a-cli) for commands.

```text
Run only the local flags.find example in https://github.com/words-with-agents/whocalls#readme and show its output without making a write.
```

## Define the flag operations

Call `defineOperation<App>()` for a typed builder. Each operation needs a `name`, `kind` (`read`, `write` or `destructive`), `description`, `input` schema and `run` (plus `report` for non-reads). Operation names require at least two dotted lowercase segments starting with letters, allowing single internal hyphens.

Calling `createRegistry(operations, options)` validates definitions and MCP declarations at construction. Uncovered operations and missing surfaces for `callers` surface in `checkInterfaces`. Every supplied server adapter dispatches through `registry.call`, and your host passes session data via `context`.

In `src/registry.ts`, `flags.find` filters keys by substring (`query` defaults to `""`). `flags.set` requires approval in production. It returns `FLAG_NOT_FOUND` (status `404`, `changed: "no"`) when missing, and reports unchanged repeats. Destructive `cache.clear` is excluded from MCP and UI. Non-reads require a signed-in user, and grant keys combine operation, input hash and actor ID or `person`.

### `src/registry.ts`

<!-- example: registry.ts -->

```ts
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { createRegistry, defineOperation, OperationError, unchanged } from "whocalls";
import * as v from "valibot";

// What your handlers need: a database, a client, the current user's permissions.
export interface App {
  flags: Map<string, "on" | "off">;
  /** Approvals a person granted. A call consumes its grant. */
  grants: Set<string>;
}

const operation = defineOperation<App>();

const environment = v.pipe(
  v.picklist(["staging", "production"]),
  v.description("The environment the flag lives in."),
);

export const findFlags = operation({
  name: "flags.find",
  kind: "read",
  description: "Finds flags by name. Use it before setting a flag to see its state.",
  input: toStandardJsonSchema(
    v.object({
      query: v.optional(v.pipe(v.string(), v.description("Part of the flag name.")), ""),
    }),
  ),
  run: (input, ctx) => ({
    flags: [...ctx.app.flags]
      .filter(([key]) => key.includes(input.query))
      .map(([key, state]) => ({ key, state })),
  }),
  mcp: { tool: "find_flags", title: "Find flags" },
});

export const setFlag = operation({
  name: "flags.set",
  kind: "write",
  description: "Turns a flag on or off in one environment. Production needs a person's approval.",
  input: toStandardJsonSchema(
    v.object({
      environment,
      flag: v.pipe(v.string(), v.minLength(1), v.description("The flag name, such as checkout.")),
      state: v.pipe(v.picklist(["on", "off"]), v.description("The state to set.")),
    }),
  ),
  approval: (input) => input.environment === "production",
  run: (input, ctx) => {
    const key = `${input.environment}/${input.flag}`;
    const current = ctx.app.flags.get(key);
    if (current === undefined) {
      throw new OperationError({
        code: "FLAG_NOT_FOUND",
        why: `There is no flag "${input.flag}" in ${input.environment}.`,
        fix: "Find the flag's name with flags.find.",
        status: 404,
        changed: "no",
      });
    }
    if (current === input.state) return unchanged(input, `${input.flag} was already ${current}.`);
    ctx.app.flags.set(key, input.state);
    return input;
  },
  report: (output) => `${output.flag} is now ${output.state} in ${output.environment}.`,
  mcp: { tool: "set_flag", title: "Set a flag" },
});

export const clearCache = operation({
  name: "cache.clear",
  kind: "destructive",
  description: "Clears the flag cache, so every service reads flags again.",
  input: toStandardJsonSchema(v.object({})),
  run: () => ({ cleared: true }),
  report: () => "Cleared the flag cache.",
  exclude: {
    mcp: "Clearing the cache slows every service for a minute. An operator runs `acme cache clear`.",
    ui: "Only operators clear the cache, from the CLI.",
  },
});

export const registry = createRegistry([findFlags, setFlag, clearCache], {
  name: "acme",
  version: "1.0.0",
  callers: ["cli", "mcp", "http", "ui"],
  // Runs before every operation's own `allow`, on every interface.
  allow: (ctx, op) => (op.kind === "read" || ctx.user ? true : { needs: "a signed-in user" }),
  approval: {
    // True when a person approved this exact request. You store and consume the grants.
    check: ({ operation, inputHash, ctx }) =>
      ctx.app.grants.delete(`${operation}:${inputHash}:${ctx.actor?.id ?? "person"}`),
    url: ({ operation }) => `https://flags.example/approve?operation=${operation}`,
  },
});

export function createApp(): App {
  return {
    flags: new Map([
      ["staging/checkout", "on"],
      ["production/checkout", "on"],
      ["production/dark-mode", "off"],
    ]),
    grants: new Set(),
  };
}
```

## Inspect a call

A `Result` holds `ok`, `operation`, `changed` and `durationMs`. Success adds `output` and optional `message`, while failure adds `failure`. A `Failure` requires `code` and `why`, allowing `fix`, `docs`, `needs`, `approvalUrl`, `issues`, `status` and `details`.

```typescript
type Result<Output> =
  | {
      ok: true;
      operation: string;
      changed: "yes" | "no";
      output: Output;
      message?: string;
      durationMs: number;
    }
  | {
      ok: false;
      operation: string;
      changed: "no" | "unknown";
      failure: Failure;
      durationMs: number;
    };

interface Failure {
  code: string;
  why: string;
  fix?: string;
  docs?: string;
  needs?: string;
  approvalUrl?: string;
  issues?: { path: string; message: string }[];
  status?: number;
  details?: Record<string, unknown>;
}
```

Reads and dry runs report `changed: "no"`. Non-read successes report `changed: "yes"` unless `unchanged(output, message?)` overrides it and optionally replaces `message`. Handler errors become `Result` values, though a throwing host hook such as `allow` can reject direct `registry.call`.

### `src/calls.ts`

<!-- example: calls.ts -->

```ts
import { createApp, registry } from "./registry.ts";

const app = createApp();
const person = { caller: "cli", app, user: { id: "maxi" } } as const;

export const found = await registry.call("flags.find", { query: "dark" }, person);

// A write that works, and one that changes nothing.
export const turnedOff = await registry.call(
  "flags.set",
  { environment: "staging", flag: "checkout", state: "off" },
  person,
);
export const alreadyOff = await registry.call(
  "flags.set",
  { environment: "staging", flag: "checkout", state: "off" },
  person,
);

// Production needs a person's approval, which the input cannot carry.
export const needsApproval = await registry.call(
  "flags.set",
  { environment: "production", flag: "checkout", state: "off" },
  person,
);

// A failure of the handler's own, and one before it ran.
export const missingFlag = await registry.call(
  "flags.set",
  { environment: "staging", flag: "nope", state: "on" },
  person,
);
// A model's input is not checked by the types, so a name typed as a string takes any input.
export const badInput = await registry.call("flags.set" as string, { environment: "dev" }, person);

// No signed-in user, so `allow` refuses the write.
export const notAllowed = await registry.call("cache.clear", {}, { caller: "http", app });

// Read-only mode: the same call, refused for what it is.
export const readOnly = await registry.call(
  "flags.set",
  { environment: "staging", flag: "checkout", state: "on" },
  { ...person, readOnly: true },
);
export const listed = (
  await registry.list({ caller: "mcp", app, user: { id: "maxi" }, readOnly: true })
).map((op) => op.name);
```

### Exported `calls.alreadyOff` (`durationMs` omitted)

<!-- output: calls.alreadyOff -->

```json
{
  "ok": true,
  "operation": "flags.set",
  "changed": "no",
  "output": { "environment": "staging", "flag": "checkout", "state": "off" },
  "message": "checkout was already off."
}
```

### Exported `calls.missingFlag` (`durationMs` omitted)

<!-- output: calls.missingFlag -->

```json
{
  "ok": false,
  "operation": "flags.set",
  "changed": "no",
  "failure": {
    "code": "FLAG_NOT_FOUND",
    "why": "There is no flag \"nope\" in staging.",
    "fix": "Find the flag's name with flags.find.",
    "status": 404
  }
}
```

## Build a CLI

Call `createCli(registry, options)` for a CLI whose async `run(argv)` returns an exit code. Command words split dotted names on dots, and top-level schema fields become kebab-case flags.

Text mode prints custom formatting, `message` or JSON output, plus `changed` for non-reads. Plain pipes and `--json` print the `Result`. Passing `--help` lists permitted commands or describes one command.

### `src/cli.ts`

<!-- example: cli.ts -->

```ts
import { createCli } from "whocalls/cli";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const cli = createCli(registry, {
  context: () => ({ app, user: { id: "maxi" } }),
});
```

Save `acme` beside `src/`. On Node `22.12`–`22.17`, first export `NODE_OPTIONS=--experimental-strip-types`. Node `22.18+` in the 22 line and Node 24 strip types by default. In a POSIX shell, make `acme` executable and pipe the result to see the disabled production `dark-mode` flag:

### `acme`

```js
#!/usr/bin/env node
import { cli } from "./src/cli.ts";
process.exitCode = await cli.run(process.argv.slice(2));
```

```sh
chmod +x acme
PATH="$PWD:$PATH" acme flags find --query dark | cat
```

### Piped output `cli.find` (`durationMs` omitted)

<!-- output: cli.find -->

```json
{
  "ok": true,
  "operation": "flags.find",
  "changed": "no",
  "output": { "flags": [{ "key": "production/dark-mode", "state": "off" }] }
}
```

Host `flags` pass typed values into `context` and work before or after a command, like `--staging` with `flags find`. Input flags win collisions after the command, so help points shadowed host flags before it. Use `approvalMessage` for prompts, `groups` for group help, and `cli.matches(argv)` to match commands and groups.

### `src/cli-host.ts`

<!-- example: cli-host.ts -->

```ts
import { createCli } from "whocalls/cli";
import { createApp, registry } from "./registry.ts";

const apps = { production: createApp(), staging: createApp() };

export const cli = createCli(registry, {
  flags: { staging: { type: "boolean", description: "Call the staging app." } },
  context: ({ staging }) => ({ app: staging ? apps.staging : apps.production }),
  approvalMessage: ({ operation, flags }) =>
    `Run ${operation.name} on ${flags.staging ? "staging" : "production"}?`,
  groups: { flags: "Find feature flags and turn them on or off." },
});
```

## Declare MCP tools

Call `createMcpServer` for an SDK-free server with `fetch` (passing `Request` to `context`) and `stdio` (passing `undefined`). It supports `2026-07-28`, `2025-11-25` and `2025-06-18`. `fetch` answers a body over `4194304` bytes with `413`. A larger `http.maxBytes` on an operation with a tool or in the catalog raises that limit for the whole server. For other large inputs, such as base64 files, pass `maxBytes` to `createMcpServer`. With `mcp` in `callers`, passing `mcp: server` to `createCli` adds `acme mcp` over stdio. A client that cancels a call, by `notifications/cancelled` on stdio or by closing the HTTP response, aborts `ctx.signal`. A call cancelled before its handler starts never runs. A handler that ignores the signal runs on, and a write stopped midway keeps what it changed. Once a call finishes, its `ctx.signal` no longer aborts. For background work or a returned stream, put your shutdown signal in `app` and use `ctx.app.shutdown`.

### `src/mcp.ts`

<!-- example: mcp.ts -->

```ts
import { createMcpServer } from "whocalls/mcp";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const server = createMcpServer(registry, {
  instructions: "Find flags before you set one.",
  // `request` is undefined over stdio. Read the person from your session when it is not.
  context: () => ({ app, user: { id: "maxi" }, actor: { id: "assistant", kind: "agent" } }),
});

// Over stdio: `await server.stdio()`. Over HTTP, on Node, a Worker or any fetch runtime:
export default { fetch: (request: Request) => server.fetch(request) };
```

When `callers` includes `mcp`, each operation requires an `mcp` entry or a nonblank `exclude.mcp` reason (blank reasons throw). Server construction fails if any MCP tool or catalog input schema lacks JSON Schema `type: "object"`.

Direct tools set snake-case `tool` and `title`. Using `mcp.via` names a direct-tool operation of equal or stronger kind (`read`, `write`, `destructive`) with no direct child access. Since `via` only records coverage, the parent must invoke `ctx.call` (operation or name). It returns output or throws `OperationError`, bypasses direct exclusions, inherits the parent signal and clears `timeoutMs`.

Visible `catalog: true` entries expose `search_operations`, `describe_operation`, `run_read_operation` and (for visible non-read-only writes) `run_write_operation`, rejecting non-catalog targets. Excluded names sent to `tools/call` yield `Unknown tool`, while direct `registry.call` with caller `mcp` can return the exclusion reason.

Use `mcp.format(output)` to change success text while keeping `Result` in `structuredContent`. Omitting `openWorld` implies `openWorldHint: true`, and `longRunning` tool descriptions ask models to wait.

In `src/declared.ts`, `flags.set` only declares coverage and never posts a notice. The comment on `keys.rotate` applies to direct registry calls. MCP clients see `Unknown tool`.

### `src/declared.ts`

<!-- example: declared.ts -->

```ts
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { createRegistry, defineOperation } from "whocalls";
import * as v from "valibot";

const operation = defineOperation();
const input = toStandardJsonSchema(v.object({}));

// A job someone asks a model for: it gets a tool, named here, not derived from `flags.find`.
const find = operation({
  name: "flags.find",
  kind: "read",
  description: "Finds flags by name.",
  input,
  run: () => [],
  mcp: { tool: "find_flags", title: "Find flags" },
});

// A step of that job, not a job: it rides on the tool of `flags.set` and gets no tool of its own.
const set = operation({
  name: "flags.set",
  kind: "write",
  description: "Turns a flag on or off and posts a notice.",
  input,
  run: () => ({}),
  report: () => "Set.",
  mcp: { tool: "set_flag", title: "Set a flag" },
});
const notice = operation({
  name: "notices.post",
  kind: "write",
  description: "Posts a notice to the team channel.",
  input,
  run: () => ({}),
  report: () => "Posted.",
  mcp: { via: "flags.set" },
});

// Rarely needed: found through the catalog tools instead of a tool of its own.
const exportFlags = operation({
  name: "flags.export",
  kind: "read",
  description: "Exports every flag as CSV.",
  input,
  run: () => "",
  mcp: { catalog: true },
});

// Left out on purpose, and the reason is the error a model reads when it asks.
const rotate = operation({
  name: "keys.rotate",
  kind: "destructive",
  description: "Rotates the signing key.",
  input,
  run: () => ({}),
  report: () => "Rotated.",
  exclude: { mcp: "A key rotation needs a person at a terminal: run `flags keys rotate`." },
});

export const registry = createRegistry([find, set, notice, exportFlags, rotate], {
  name: "flags",
  version: "1.0.0",
  callers: ["mcp"],
});
```

## Serve HTTP requests

Call `createHttpHandler` to serve `GET /operations` (manifest of permitted operations and denied entries with reasons) and `POST /operations/<name>` (JSON body returning a `Result`).

Default body limit is `1048576` bytes. Requests without `Origin` pass, `origins` allows extra origins, and unlisted foreign origins fail with `403` before body parsing. A same-origin form POST fails with `415` for its content type.

Header `whocalls-caller` (`CALLER_HEADER`) selects `ui` only when listed, defaulting to `http`. Override it with `caller(request)`. Default error statuses come from `failureStatus(code)` unless the failure sets `status`.

### `src/http.ts`

<!-- example: http.ts -->

```ts
import { createHttpHandler } from "whocalls/http";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const handler = createHttpHandler(registry, {
  // Authenticate before `fetch`, and load the person's permissions here.
  context: (request) => ({
    app,
    ...(request.headers.has("authorization") ? { user: { id: "maxi" } } : {}),
  }),
});

// Mounted at /operations: POST /operations/flags.find, GET /operations for the manifest.
export default { fetch: (request: Request) => handler.fetch(request) };
```

Optional `output` needs Standard JSON Schema support and types handler returns without validation. Literal names in `registry.call` check input and infer output, while `string` accepts unknown input. HTTP `outputSchema` describes operation output, whereas MCP `outputSchema` describes the full `structuredContent` `Result`.

Set `http.status` to a 2xx code that allows a JSON body. The registry rejects `204` and `205`. Use `http.maxBytes` to limit the request body. Neither option can appear with `exclude.http`. This example sets status `202` and a limit of `256` bytes.

### `src/output.ts`

<!-- example: output.ts -->

```ts
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { createRegistry, defineOperation } from "whocalls";
import * as v from "valibot";

const operation = defineOperation();

const exportFlags = operation({
  name: "flags.export",
  kind: "write",
  description: "Starts an export of every flag and returns its id. It does not wait for the file.",
  input: toStandardJsonSchema(v.object({ format: v.picklist(["csv", "json"]) })),
  // The handler's return type is this schema's type, and MCP and HTTP publish the schema.
  output: toStandardJsonSchema(v.object({ id: v.string(), position: v.number() })),
  // The export is only queued, so a success answers 202, and the body is an input of its own size.
  http: { status: 202, maxBytes: 256 },
  run: () => ({ id: "export-1", position: 1 }),
  report: (output) => `Queued ${output.id}.`,
  mcp: { tool: "export_flags", title: "Export flags" },
});

export const registry = createRegistry([exportFlags], {
  name: "flags",
  version: "1.0.0",
  callers: ["mcp", "http"],
});

// A literal name checks the input and types the output: `result.output.id` is a string.
export const queued = await registry.call(
  "flags.export",
  { format: "csv" },
  { caller: "http", app: undefined },
);
```

## Call from a UI

Call `createClient<typeof registry>` to type names and inputs without importing server code at runtime. Names like `app-env.set` stay literal as `client["app-env"].set(input)` with no camel-case rewrite.

Setting `caller: "ui"` sends `whocalls-caller: ui` so UI exclusions apply on registries serving `ui`. Pass an optional final `{ signal }` to abort through `fetch`.

Both `createClient` and `createRemoteRegistry` return any JSON object with boolean `ok` regardless of status, even without other `Result` fields. For other replies, `WHOCALLS_BAD_RESPONSE` includes the status in `why`. The client reports `changed: "unknown"`. The remote registry reports `"no"` for reads and `"unknown"` otherwise. Calls can reject before `fetch` if a `headers` callback throws.

### `src/client.ts`

<!-- example: client.ts -->

```ts
import { createClient } from "whocalls/client";
import type { registry } from "./registry.ts";

// Only the registry's type crosses into the UI, so none of its code ships.
export const client = createClient<typeof registry>({
  baseUrl: "https://flags.example/operations",
  caller: "ui",
  headers: { authorization: "Bearer token" },
});
```

### `src/ui/flags.ts`

<!-- example: ui/flags.ts -->

```ts
import { client } from "../client.ts";

export async function turnOff(flag: string): Promise<string> {
  const result = await client.flags.set({ environment: "staging", flag, state: "off" });
  return result.ok ? result.message : result.failure.why;
}

export async function listFlags(): Promise<string[]> {
  const result = await client.flags.find({ query: "check" });
  return result.ok ? result.output.flags.map((flag) => flag.key) : [];
}
```

## Restrict writes

Permissions control which callers may list or run operations. Registry `allow` runs first and short-circuits operation `allow` on refusal. Both return `true` or `{ needs }`, synchronously or asynchronously. `allow` may take as long as the call's time limit, and the handler then gets the whole limit for itself. Past it the call fails with `WHOCALLS_TIMEOUT` and the handler never runs. A list fails once `allow` holds it past the registry's `timeoutMs`. Without a limit, only a cancel ends the wait. If your permission lookup can take longer than a limit you set, raise that `timeoutMs`, since such a call fails even when the lookup would have allowed it.

Calling `registry.list(ctx)` awaits permissions without input, while calls recheck with validated input. `search_operations` and CLI help for one group check only the operations that match, so an `allow` that throws for another operation does not fail them. Omitting `user` denies writes only if your host policy requires a signed-in user.

Setting `readOnly: true` (or CLI `--read-only`) refuses non-reads unless `readOnlyWhen(input)` returns true. Read-only lists and MCP tools can still include a conditional write whose input is later refused.

Calling `registry.denied(ctx)` lists served but refused operations with `needs`, omitting exclusions. MCP `initialize` and `server/discover` append denied tools and catalog entries to host instructions. Hidden catalog entries return `WHOCALLS_NOT_ALLOWED` with `needs`, while non-catalog names return `WHOCALLS_NOT_IN_CATALOG`.

### Exported `calls.readOnly` (`durationMs` omitted)

<!-- output: calls.readOnly -->

```json
{
  "ok": false,
  "operation": "flags.set",
  "changed": "no",
  "failure": {
    "code": "WHOCALLS_READ_ONLY",
    "why": "flags.set is a write operation and this call is read-only.",
    "fix": "Ask a person to run it from a session that can write."
  }
}
```

## Require approval

A grant is a single-use approval stored and consumed by your host. If any operation declares `approval: "person"` or a predicate, configure `approval.check` when creating the registry. When `"person"` or a true predicate requires approval, `approval.check` receives the operation name, validated input, hash and context. A trusted direct call with `confirmedByPerson` skips that check. Approval never travels in input fields like `approved`, and adapters strip host-supplied `confirmedByPerson`.

Approval follows read-only and permission checks. Missing grants return `WHOCALLS_APPROVAL_REQUIRED` before `run`, with `approvalUrl` when configured. MCP URL elicitation depends on protocol and client support, and the client performs retries.

### Exported `calls.needsApproval` (`durationMs` omitted)

<!-- output: calls.needsApproval -->

```json
{
  "ok": false,
  "operation": "flags.set",
  "changed": "no",
  "failure": {
    "code": "WHOCALLS_APPROVAL_REQUIRED",
    "why": "flags.set needs a person's approval for this input.",
    "fix": "Ask a person to approve it at https://flags.example/approve?operation=flags.set, then call again with the same input.",
    "approvalUrl": "https://flags.example/approve?operation=flags.set"
  }
}
```

Valid destructive CLI calls require confirmation before dispatch unless dry or explicitly read-only. When the CLI can prompt in interactive text mode, it asks and defaults to no. Without a prompt, `--yes` confirms unless readerly detects an agent. The CLI retries once after confirmation only for an unconfirmed `WHOCALLS_APPROVAL_REQUIRED` with `changed: "no"`.

Returning a `Failure` from `approval.check` uses your code, reason, fix and optional status. Other refusal codes suppress the retry prompt and URL elicitation. In `src/host.ts`, `GATEWAY_TOKEN` identifies trusted requests, and `unknown(name)` explains disabled names (returning `undefined` suggests closest names, though unknown CLI commands and MCP tools fail before lookup).

### `src/host.ts`

<!-- example: host.ts -->

```ts
import { createRegistry } from "whocalls";
import { createHttpHandler } from "whocalls/http";
import { createApp, findFlags, registry, setFlag } from "./registry.ts";

const strict = createRegistry([findFlags, setFlag], {
  ...registry.options,
  approval: {
    // `input` is validated, and a model wrote it: look for the approval in `ctx`, never in `input`.
    check: ({ operation, inputHash, ctx }) =>
      ctx.app.grants.delete(`${operation}:${inputHash}:${ctx.actor?.id ?? "person"}`) || {
        code: "CONFIRMATION_REQUIRED",
        why: `${operation} changes production, and nobody confirmed it.`,
        fix: "Ask the user to confirm the change in the console.",
        status: 409,
      },
  },
  unknown: (name) =>
    name.startsWith("experiments.")
      ? { why: "Experiments are off in this app.", fix: "Set `experiments: true` and redeploy." }
      : undefined,
});

const app = createApp();

export const handler = createHttpHandler(strict, {
  context: () => ({ app, user: { id: "maxi" } }),
  // Only the gateway knows the token, so a browser cannot pass for a model or the reverse.
  caller: (request) =>
    request.headers.get("x-gateway-token") === process.env.GATEWAY_TOKEN ? "mcp" : "ui",
});

const context = { caller: "mcp", app, user: { id: "maxi" } } as const;
export const refused = await strict.call(
  "flags.set",
  { environment: "production", flag: "checkout", state: "off" },
  context,
);
export const off = await strict.call("experiments.start" as string, {}, context);
```

### Exported `host.refused` (`durationMs` omitted)

<!-- output: host.refused -->

```json
{
  "ok": false,
  "operation": "flags.set",
  "changed": "no",
  "failure": {
    "code": "CONFIRMATION_REQUIRED",
    "why": "flags.set changes production, and nobody confirmed it.",
    "fix": "Ask the user to confirm the change in the console.",
    "status": 409
  }
}
```

### Exported `host.off` (`durationMs` omitted)

<!-- output: host.off -->

```json
{
  "ok": false,
  "operation": "experiments.start",
  "changed": "no",
  "failure": {
    "code": "WHOCALLS_UNKNOWN_OPERATION",
    "why": "Experiments are off in this app.",
    "fix": "Set `experiments: true` and redeploy."
  }
}
```

## Call another process

Call `createRemoteRegistry` to build a `Registry` for CLI, MCP and checks from an HTTP manifest carrying names, kinds, summaries, descriptions, schemas, hints, CLI and MCP metadata and exclusions.

Remote calls check unknown names and local exclusions before posting, while the server validates, authorizes and runs the POST. The remote registry never sends `confirmedByPerson`. The example signs operation and hash with a shared key, and production proofs should bind user and expiry. Remote hashes use submitted input while server hashes use validated input, so defaults or transforms can change them.

Remote `headers` run on calls and on the `GET /operations?view=access` that `list` and `denied` send, which returns only names and what denied entries need. An MCP catalog call or description adds `&operation=<name>`, so the server checks that operation alone. Calls and access reads each time out after `timeoutMs`, `30000` ms by default, with context timeout winning. Only a long-running call has no default limit; the access read before it does. A catalog call, CLI help or HTTP manifest whose access read runs out of time fails with `WHOCALLS_TIMEOUT` and `changed: "no"`, while `tools/list` and `initialize` answer `-32603`. `fetchManifest` stops once `30000` ms pass with nothing received, and never for its total time, so a slow manifest that keeps arriving succeeds. Unreachable calls return `WHOCALLS_REMOTE_FAILED`. Transport and bad-response failures report `changed: "unknown"` for writes and `"no"` for reads.

Remote stubs omit formatters and `readOnlyWhen`, so a remote CLI may prompt before a destructive dry run. The server sees caller `http` by default, and remote read-only calls set `whocalls-read-only: 1`, which only narrows access.

### `src/remote.ts`

<!-- example: remote.ts -->

```ts
import { createHmac } from "node:crypto";
import { createRegistry, type Operation, type Registry } from "whocalls";
import { createHttpHandler, type HttpHandler } from "whocalls/http";
import { createRemoteRegistry, fetchManifest } from "whocalls/remote";
import { registry, type App } from "./registry.ts";

/** "A person approved this exact request", signed with a key both hosts hold and no model can read. */
export const approvalProof = (key: string, operation: string, inputHash: string): string =>
  createHmac("sha256", key).update(`${operation}\n${inputHash}`).digest("hex");

// The app's host runs the operations. Its context keeps the proof, and its check verifies it.
export function appHandler(app: App, key: string): HttpHandler {
  const operations: readonly Operation<App & { proof?: string }>[] = registry.operations;
  const acme = createRegistry(operations, {
    ...registry.options,
    approval: {
      check: ({ operation, inputHash, ctx }) =>
        ctx.app.proof === approvalProof(key, operation, inputHash),
    },
  });
  return createHttpHandler(acme, {
    context: (request) => ({
      app: { ...app, proof: request.headers.get("whocalls-approval") ?? undefined },
      ...(request.headers.has("authorization") ? { user: { id: "maxi" } } : {}),
    }),
  });
}

// The console's host runs none of them. Pass this registry to `createCli` or `createMcpServer`.
export async function consoleRegistry(
  baseUrl: string,
  token: string,
  key: string,
  fetch = globalThis.fetch,
): Promise<Registry<undefined>> {
  const authorization = `Bearer ${token}`;
  return createRemoteRegistry({
    manifest: await fetchManifest({ baseUrl, fetch, headers: { authorization } }),
    baseUrl,
    fetch,
    callers: ["cli"],
    headers: ({ ctx, call }) => ({
      authorization,
      // A person answered the CLI's prompt: the app gets proof of this request, never a boolean.
      ...(ctx.confirmedByPerson && call
        ? { "whocalls-approval": approvalProof(key, call.operation, call.inputHash) }
        : {}),
    }),
  });
}
```

## Check interface coverage

A surface is the static entry list an interface exposes (`surface()` builds it without running operations). A boundary is the denial layer guarding non-read handlers across adapters.

Calling `checkInterfaces` compares both directions and returns `problems` and `matrix`. Passing `mcpToolList: checkMcpToolList` from [is-mcp-ok](https://github.com/words-with-agents/is-mcp-ok) adds external checks. Built-in checks still warn `MCP_UNDESCRIBED_PROPERTY` on generated tools with undescribed properties. Use `formatMatrix(registry)` from `whocalls` for Markdown, or run `npx whocalls ./src/registry.ts` (loads `registry` or default export, `--json` puts the matrix in `answer`). Loading `.ts` uses the [Node type-stripping rules](#build-a-cli) above. Otherwise the binary returns `WHOCALLS_NO_TYPESCRIPT` with the command that turns it on, or `WHOCALLS_TYPESCRIPT_SYNTAX` for enums, namespaces or parameter properties.

The complete, handwritten and boundary examples yield no problems.

### `src/check.ts`

<!-- example: check.ts -->

```ts
import { checkInterfaces, uiSurface } from "whocalls/check";
import { scanClientCalls } from "whocalls/vite";
import { cli } from "./cli.ts";
import { handler } from "./http.ts";
import { server } from "./mcp.ts";
import { registry } from "./registry.ts";

export const { problems, matrix } = checkInterfaces(registry, {
  cli: cli.surface(),
  mcp: server.surface(),
  http: handler.surface(),
  // The files that call the typed client: `src` in your project.
  ui: uiSurface(scanClientCalls({ root: import.meta.dirname, include: ["ui"] })),
});
```

### Exported `check.matrix`

<!-- output: check.matrix -->

```text
| operation   | cli         | mcp        | http        | ui         |
| ----------- | ----------- | ---------- | ----------- | ---------- |
| flags.find  | flags find  | find_flags | flags.find  | flags.find |
| flags.set   | flags set   | set_flag   | flags.set   | flags.set  |
| cache.clear | cache clear | excluded   | cache.clear | excluded   |
```

Leaving out `set_flag` and UI produces `MISSING` and `NO_SURFACE`:

### `src/missing.ts`

<!-- example: missing.ts -->

```ts
import { checkInterfaces } from "whocalls/check";
import { cli } from "./cli.ts";
import { handler } from "./http.ts";
import { server } from "./mcp.ts";
import { registry } from "./registry.ts";

// An MCP server that lost its set_flag tool, and no UI surface at all.
export const { problems } = checkInterfaces(registry, {
  cli: cli.surface(),
  mcp: server.surface().filter((entry) => entry.id !== "set_flag"),
  http: handler.surface(),
});
```

### Exported `missing.problems`

<!-- output: missing.problems -->

```json
[
  {
    "code": "MISSING",
    "severity": "error",
    "caller": "mcp",
    "operation": "flags.set",
    "why": "flags.set is neither served on mcp nor excluded from it.",
    "fix": "Serve it on mcp, or add exclude.mcp with why, and where to do it instead."
  },
  {
    "code": "NO_SURFACE",
    "severity": "error",
    "caller": "ui",
    "why": "The registry serves ui, and the check got nothing it serves.",
    "fix": "Pass surfaces.ui, from uiSurface(scan), with the scan from whocallsUi or scanClientCalls."
  }
]
```

Calling `checkBoundary` probes each non-read through each adapter with a denied context. Its probing copy replaces non-read handlers, strips confirmation, disables grants and removes `onCall`.

### `src/boundary.ts`

<!-- example: boundary.ts -->

```ts
import { checkBoundary, type BoundaryAdapter } from "whocalls/check";
import { createHttpHandler } from "whocalls/http";
import type { Result } from "whocalls";
import { createApp, registry, type App } from "./registry.ts";

// An adapter takes a call the way its interface would. `ctx` lacks `caller`: the adapter sets it.
const http: BoundaryAdapter<App> = {
  name: "http",
  // `probing` is the copy checkBoundary made, with its write handlers swapped for a probe.
  async call(probing, name, input, ctx) {
    const handler = createHttpHandler(probing, { context: () => ctx });
    const response = await handler.fetch(
      new Request(`https://flags.example/operations/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
    return (await response.json()) as Result;
  },
};

export const { problems } = await checkBoundary(registry, [http], {
  // A context that `allow` refuses for every write: nobody is signed in.
  denied: { app: createApp() },
  // A valid input per write, so each call gets past validation to `allow`.
  operations: { "flags.set": { environment: "staging", flag: "checkout", state: "off" } },
});
```

Handwritten adapters use `mcpSurface(registry, tools)` (including `via`), `cliSurface(commands)`, `httpSurface(manifest)` (reads `operations` only) and `uiSurface(scan)` (one action per file). Standalone entries need `{ id, only: reason }`. Use `toolOf(operation)` and `toolHints(operation)` from `whocalls/mcp` for a direct tool (`undefined` if none) and its annotations.

### `src/handwritten.ts`

<!-- example: handwritten.ts -->

```ts
import { checkInterfaces, cliSurface, httpSurface, mcpSurface, uiSurface } from "whocalls/check";
import { registry } from "./registry.ts";

const tool = (name: string, readOnly: boolean) => ({
  name,
  inputSchema: { type: "object" as const },
  annotations: readOnly
    ? { readOnlyHint: true }
    : { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
});
const route = (name: string, kind: "read" | "write" | "destructive") => ({
  name,
  kind,
  summary: "",
  description: "",
  inputSchema: {},
});

// What a server written by hand lists, a CLI it prints and a UI it calls, in the shapes the check reads.
export const { problems } = checkInterfaces(registry, {
  // The result of your server's `tools/list`.
  mcp: mcpSurface(registry, [tool("find_flags", true), tool("set_flag", false)]),
  cli: cliSurface([
    { command: ["flags", "find"], operation: "flags.find" },
    { command: ["flags", "set"], operation: "flags.set" },
    { command: ["cache", "clear"], operation: "cache.clear" },
  ]),
  // The operations in the body of `GET /operations`.
  http: httpSurface({
    operations: [
      route("flags.find", "read"),
      route("flags.set", "write"),
      route("cache.clear", "destructive"),
    ],
  }),
  // Per file, the operations it calls.
  ui: uiSurface({ "src/Flags.vue": ["flags.find", "flags.set"] }),
});
```

## Trace UI calls

Static scanning finds UI call sites in source files, whereas `onCall` counts observed runtime calls.

Calling `scanClientCalls` maps relative paths to calls and omits empty files. It recurses `include` (default `["src"]`) for `client` names (default `["client"]`) across JS, TS, Vue and Svelte, skipping `node_modules`, `dist` and `.git`. The scanner matches chains of two or more segments, multiline access, optional chaining, quoted brackets and literal `client.call("flags.set", ...)`. Dynamic names, unconfigured aliases and direct `fetch` are invisible. Comments count, and helper calls map to the file holding the call. Calling `client.value.toString()` misses the lowercase pattern, though lowercase false positives can yield `UNKNOWN_OPERATION`.

### `src/scan.ts`

<!-- example: scan.ts -->

```ts
import { scanClientCalls } from "whocalls/vite";

// File names are relative to `root`. A file with no call is left out.
export const scan = scanClientCalls({ root: import.meta.dirname, include: ["ui"] });
```

### Exported `scan.scan` (map as object)

<!-- output: scan.scan -->

```json
{ "ui/flags.ts": ["flags.find", "flags.set"] }
```

Use `whocallsUi` to write `.whocalls/ui.json` at Vite build start, inspired by [nostics](https://github.com/vercel-labs/nostics).

### `vite.config.ts`

<!-- example: vite-plugin.ts -->

```ts
import { whocallsUi } from "whocalls/vite";

export default {
  // At each build it writes the scan to .whocalls/ui.json, for `uiSurface` in your test.
  plugins: [whocallsUi({ include: ["src"], client: ["client", "api"] })],
};
```

The `onCall` hook runs after each completed call, including nested calls. Nested writes start in finish order, up to 8 at once. The outermost write starts even when all 8 slots are busy. A nested timeout whose own audit queues behind other writes propagates immediately to its handler. If that audit starts while the outermost caller is still waiting, the caller waits for it up to its enclosing deadline. The outermost caller gets its result once all of those audit writes have landed, or stops waiting for nested ones when their time limit passes; they keep running. A handler waits for a nested write only when all slots are busy or the outermost call has finished. It cannot count on reading them, and an audit that writes through the handler's own transaction may miss the commit, so give it its own connection. Its event carries `caller`, `user`, `actor`, `parent`, `result` and unexpected handler or report errors. Errors in `onCall` are swallowed. This example counts two UI calls and one MCP call.

### `src/usage.ts`

<!-- example: usage.ts -->

```ts
import { createRegistry } from "whocalls";
import { clearCache, createApp, findFlags } from "./registry.ts";

export const usage = new Map<string, number>();

// `onCall` runs after every call, nested ones too, with the interface that made it.
const counted = createRegistry([findFlags, clearCache], {
  name: "acme",
  version: "1.0.0",
  callers: ["cli", "mcp", "http", "ui"],
  onCall: ({ caller, result, error }) => {
    const key = `${caller} ${result.operation}`;
    usage.set(key, (usage.get(key) ?? 0) + 1);
    // The caller reads only that the call failed unexpectedly, so log the cause here.
    if (error !== undefined) console.error(result.operation, error);
  },
});

const app = createApp();
await counted.call("flags.find", {}, { caller: "ui", app });
await counted.call("flags.find", {}, { caller: "mcp", app });
await counted.call("flags.find", {}, { caller: "ui", app });
```

### Exported `usage.usage` (map as object)

<!-- output: usage.usage -->

```json
{ "ui flags.find": 2, "mcp flags.find": 1 }
```

## CLI options

Individual flags override fields in `--input`. No local timeout applies by default. A timeout aborts the signal and races the handler, so code ignoring the signal can continue.

| Option or metadata     | Behavior                                                                                                                                                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--input <value>`      | Accepts JSON, `@file` (relative to `cwd` or process directory) or `-` for stdin                                                                                                                                                         |
| `--timeout <ms>`       | Whole milliseconds `1` to `2147483647`, for the permission check and again for the handler                                                                                                                                              |
| Flag parsing           | Nullable flags accept `null`, scalar unions try types in order (preferring unrestricted text), enums enforce listed values, repeated array flags append, object unions expose all properties and require those required in every branch |
| `cli.command`          | Replaces default dotted command words                                                                                                                                                                                                   |
| `cli.positional`       | Reserves required inputs and fills optional ones in order (`<req>` and `[opt]` in help)                                                                                                                                                 |
| `cli.default: true`    | Runs command on parent group (needs at least two words, unique in group, labeled `(default)`)                                                                                                                                           |
| `cli.format(output)`   | Replaces text output on success                                                                                                                                                                                                         |
| `cli.exitCode(output)` | Overrides successful exit code without changing `ok`                                                                                                                                                                                    |
| `longRunning: true`    | Adds a minutes warning to help, skips registry timeout for its handler, shows text progress after 2 seconds                                                                                                                             |
| `timeoutMs`            | Operation timeout overrides registry default                                                                                                                                                                                            |

## Results and failures

Rejections before `run` report `changed: "no"`. A write that throws or times out may have mutated state, so check before retrying `changed: "unknown"`. An `OperationError` keeps its code (HTTP `status` or `500`, normally CLI exit `1`) and may set `changed: "no"`. JSON objects in `OperationError.details` reach callers in `failure.details`, omitted from CLI human text. Write and destructive operations need `report(output, input)` (`ResultOf` requires a success message), and a throwing `report` yields `WHOCALLS_FAILED` even after a write. Unrecognized CLI commands return `WHOCALLS_USAGE` with exit `2`.

| Code                         | HTTP status | CLI exit code | Meaning                                                                                                              |
| ---------------------------- | ----------- | ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `WHOCALLS_UNKNOWN_OPERATION` | 404         | 2             | Unknown operation name (unmatched CLI command). Fix lists closest names unless `unknown` explains it.                |
| `WHOCALLS_EXCLUDED`          | 404         | 2             | Caller is excluded (unmatched CLI command). `why` gives the reason.                                                  |
| `WHOCALLS_INVALID_INPUT`     | 400         | 2             | Validation failed. `issues` lists the first 100 paths and messages, and `why` gives the total when there are more.   |
| `WHOCALLS_READ_ONLY`         | 403         | 1             | Requested input writes in read-only mode.                                                                            |
| `WHOCALLS_NOT_ALLOWED`       | 403         | 1             | Permission hook refused. `needs` says what is missing.                                                               |
| `WHOCALLS_APPROVAL_REQUIRED` | 409         | 1             | Approval missing. Optional `approvalUrl` points to the approval page.                                                |
| `WHOCALLS_CANCELLED`         | 499         | 1             | `ctx.signal` aborted before `run`. A single-use approval already checked stays used.                                 |
| `WHOCALLS_TIMEOUT`           | 504         | 1             | The handler, or the permission check before it, exceeded its time limit.                                             |
| `WHOCALLS_FAILED`            | 500         | 1             | Unexpected handler or `report` error hidden from callers and sent to [`onCall`](#trace-ui-calls).                    |
| `WHOCALLS_HOST_FAILED`       | 500         | 1             | Adapter caught a throwing host hook (`context`, `allow`, `approval.check`, `unknown`, `caller`) and hid its message. |

HTTP-only rejections (never returned by the CLI):

| Code                              | HTTP status | Cause                            |
| --------------------------------- | ----------- | -------------------------------- |
| `WHOCALLS_INVALID_JSON`           | 400         | Malformed JSON body              |
| `WHOCALLS_FORBIDDEN_ORIGIN`       | 403         | Untrusted browser origin         |
| `WHOCALLS_UNKNOWN_ROUTE`          | 404         | Path outside base path           |
| `WHOCALLS_METHOD_NOT_ALLOWED`     | 405         | Wrong HTTP verb                  |
| `WHOCALLS_BODY_TOO_LARGE`         | 413         | Body exceeded byte limit         |
| `WHOCALLS_UNSUPPORTED_MEDIA_TYPE` | 415         | Missing or non-JSON content type |

## Check findings

| Code                         | Severity | Cause and remedy                                                               |
| ---------------------------- | -------- | ------------------------------------------------------------------------------ |
| `MISSING`                    | error    | Uncovered, unexcluded operation. Serve it or add `exclude.<caller>`.           |
| `EXCLUDED_BUT_SERVED`        | error    | Excluded operation still served. Remove it or its exclusion.                   |
| `UNKNOWN_ENTRY`              | error    | Unmapped entry. Map it or add `{ id, only: reason }`.                          |
| `UNKNOWN_OPERATION`          | error    | Entry names a nonexistent operation. Fix or remove it.                         |
| `NO_SURFACE`                 | error    | Listed caller has no surface. Pass its surface to `checkInterfaces`.           |
| `MULTI_OPERATION_ACTION`     | warning  | UI action calls several non-reads. Split or add a backend operation.           |
| `MCP_HINT_MISMATCH`          | error    | Declared tool annotations differ from operation hints. Align them.             |
| `MCP_OUTPUT_SCHEMA_MISMATCH` | error    | Declared tool output schema missing or differs. Match registry schema.         |
| `MCP_UNDESCRIBED_PROPERTY`   | warning  | Top-level input property lacks description. Add schema description.            |
| `MCP_TOO_MANY_TOOLS`         | warning  | Over `30` MCP tools exposed. Group with `via` or `catalog`.                    |
| `HANDLER_RAN`                | error    | Boundary probe reached a non-read handler. Enforce checks via `registry.call`. |
| `NOT_REACHED`                | warning  | Invalid input blocked a boundary probe. Supply valid probe input.              |

## License

[MIT](LICENSE)
