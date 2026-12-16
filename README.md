# whocalls

whocalls keeps one list of the operations a tool can do and serves it to a CLI, an MCP server, an HTTP API and a UI, with a check that fails when an interface leaves one out without a written reason.

A tool has a CLI, an MCP server, an HTTP API and a UI, and each is written by hand, so they drift.
An operation exists in one and is missing in another, and nobody decided that.
whocalls turns "nobody decided" into a failing test.

## Install

```sh
pnpm add whocalls
```

whocalls requires Node 22.12 or later. It needs a schema library that implements [Standard Schema](https://standardschema.dev) together with its JSON Schema interface, such as valibot with `@valibot/to-json-schema`, zod or arktype. The only dependency is [readerly](https://github.com/words-with-agents/readerly), which the CLI uses to print. It is at 0.x, so minor versions can break the API.

## Quick start

Define the operations once. Each one is a job someone would name: a kind, a description, an input schema and a handler.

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

`callers` lists the interfaces this tool serves. `createRegistry` throws, naming the operation, when one is neither served nor excluded on a caller you listed, so you cannot forget one.

Every interface is an adapter over `registry.call`. Each takes a `context` that says who is asking, which you build from your own session.

### CLI

<!-- example: cli.ts -->

```ts
import { createCli } from "whocalls/cli";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const cli = createCli(registry, {
  context: () => ({ app, user: { id: "maxi" } }),
});
```

In your bin file, run `process.exitCode = await cli.run(process.argv.slice(2))`. The command is the operation name split on dots, and each property of the input is a flag:

```sh
acme flags find --query dark
```

A person at a terminal reads the message. A pipe, or `--json`, gets the full `Result`:

<!-- output: cli.find -->

```json
{
  "ok": true,
  "operation": "flags.find",
  "changed": "no",
  "output": { "flags": [{ "key": "production/dark-mode", "state": "off" }] }
}
```

`acme --help` lists the commands, `acme flags set --help` describes one, and `--input <json | @file | ->` passes the whole input. `--timeout <ms>` stops the call after that long, in place of every other limit.

A flag takes the word `null` when its type admits null. A union of scalars tries each type, but keeps the word as text when a string is one of them. Lists repeat the flag: `--tag a --tag b`. When the input is a union of objects, each property of any of them is a flag, required when every object requires it.

The host can add its own flags. `context` gets their values, typed:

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

`acme --staging flags find` and `acme flags find --staging` both call staging. When an input property has the same flag, it wins after the command, and the help says to put the host flag before it. `approvalMessage` writes the question a person answers before a destructive or approved call, `groups` describes each group in the help, and `cwd` is where `--input @file` looks. `cli.matches(argv)` says whether `run` would take these words, so a bigger CLI can hand over only the commands this one serves.

The `cli` entry of an operation shapes its command:

- `command` replaces the name's segments, and `positional` names input properties taken in order from the words after it.
- `default: true` makes the group run it too: with it on `flags.find`, `acme flags` finds flags, and `acme flags --help` lists the group with `flags find` marked `(default)`. One per group, and only on a command of two or more words.
- `format(output)` is what a successful call prints instead of the message or the output as JSON. `--json` and a pipe still get the `Result`.
- `exitCode(output)` is the exit code of a successful call, such as 1 when a check found problems. The `Result` stays `ok: true`.

`positional` fills the required properties first, then the optional ones in order: with `positional: ["project", "key"]` and an optional project, `acme secrets get KEY` sets the key, and the help shows `[project] <key>`.

An operation with `longRunning: true` can take minutes. Its help says so, and a person at a terminal sees a line saying so once the call passes two seconds. The registry's `timeoutMs` stops any other operation that runs longer; an operation's own `timeoutMs` applies to it either way.

### MCP server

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

The server speaks the `2026-07-28`, `2025-11-25` and `2025-06-18` revisions, with no SDK. `acme mcp` serves it over stdio when you pass `createCli` the option `mcp: server`.

### HTTP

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

`POST /operations/<name>` takes the input as JSON and always answers with the `Result`. `GET /operations` lists the operations the caller may use, with their JSON Schemas. A browser request from another origin gets 403, and so does a form post, which cannot send `content-type: application/json`.

A request counts as the caller `http`, or `ui` when it sends `whocalls-caller: ui`, which any client can. When your host knows better, pass `caller: (request) => ...` and return one of the registry's callers, such as `mcp` for a request your gateway signed: that caller's exclusions apply, and the header is ignored. `whocalls/http` also exports the header's name as `CALLER_HEADER`, and `failureStatus(code)`, the status the handler answers a failure code with.

An operation can declare the shape of its result and tune its route:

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

`output` is a Standard JSON Schema of what the handler returns. It types the handler and the `Result`, and `registry.call` with a literal name checks the input and returns `Result<Output>`; with a name that is only a `string` it takes any input. The schema is a contract for callers, not a check: the registry does not validate the output, and a handler that returns another shape still succeeds. MCP serves it as the tool's `outputSchema`, written for the `structuredContent` the tool returns, which is the whole `Result` and not just `output`, and the HTTP manifest carries the schema as it is in `outputSchema`. `checkInterfaces` reports `MCP_OUTPUT_SCHEMA_MISMATCH` for a hand-written tool whose `outputSchema` differs from `toolOf(operation).outputSchema`.

`http.status` is the status of a successful call, 200 to 299, and `http.maxBytes` replaces the handler's `maxBytes` for that route. Neither goes with `exclude.http`. The typed client and a remote registry take any status with a `Result` body as it comes.

### Typed client in a UI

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

Names and inputs are checked by TypeScript. A name segment may have hyphens, as in `app-env.set`: the CLI command is `acme app-env set`, the route `/operations/app-env.set`, and the client reaches it as `client["app-env"].set(input)`. There is no camelCase alias, so a name has one spelling everywhere. The client returns the server's `Result` for every status. An answer that is not a `Result`, such as a proxy's HTML page, is a failure too: `WHOCALLS_BAD_RESPONSE`, with the HTTP status in `why` and `changed: "unknown"`. Every call takes a signal as its last argument, `client.flags.find(input, { signal })`. The client throws only when `fetch` does, as it does for an aborted signal. `caller: "ui"` makes the registry treat the call as the UI's, so `exclude.ui` applies.

## MCP tools are declared, not derived

There is no option that turns every operation into a tool. Most operations are not jobs someone asks a model for, and a long tool list makes a model choose worse. The check warns past 30 tools.

So each operation says what it is on MCP, in exactly one of four ways:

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

- `mcp: { tool, title }` is a tool. The name must be snake case.
- `mcp: { via }` is covered by the tool of another operation, which calls it with `ctx.call`. It gets no tool of its own. The tool's operation must be a `tool`, and its kind at least as strong as this one (`read`, then `write`, then `destructive`).
- `mcp: { catalog: true }` puts the operation behind `search_operations`, `describe_operation` and `run_read_operation`. `run_write_operation` appears when a listed catalog operation writes and the call is not read-only. The runners refuse anything not in the catalog.
- `exclude: { mcp: reason }` keeps it off MCP. A model that asks for it gets the reason, and so should say where to do it instead. An empty reason throws.

`exclude` takes any caller (`cli`, `http`, `ui`) the same way. The design behind this is in [design/design.md](design/design.md).

A tool or catalog entry can also take `format(output)`, the text of a successful result in place of the message or the output as JSON; `structuredContent` keeps the `Result`. `openWorld: true` on an operation says it reaches outside the app, such as a third-party API, and `false` that it stays inside; MCP serves it as `openWorldHint`, and leaves the hint out when it is unset, which MCP reads as `true`. A `longRunning` operation's description tells the model to wait for its result instead of calling it again.

## Approval

A model cannot approve its own call. There is no `confirm`, `approved` or `force` field in an input, and an adapter never reads one.

An operation with `approval: "person"`, or a function of the input that returns true, runs only when the host's `approval.check` says a person approved this exact request. The request holds the operation name, a hash of the validated input and the actor, so a grant for one input does not cover another. You store the grants and consume them in `check`; whocalls does not.

Without a grant, the call fails and the handler does not run. The `fix` says where a person can approve it:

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

A client that supports URL elicitation gets the `approvalUrl` as a request to open it, and retries after the person approves.

Only the CLI can say that a person confirmed. At a terminal it asks, and the answer sets `confirmedByPerson`. In a script a person wrote, `--yes` does the same. When readerly detects an agent, `--yes` does nothing, so an agent that runs the CLI cannot approve its own call. Adapter contexts drop `confirmedByPerson` if a host passes it.

### The host's own answers

`approval.check` can also return a failure instead of `false`, to refuse with your own code, reason, fix and HTTP status. It sees the validated input, after read-only mode and `allow`. A refusal is final for that call: the CLI does not ask, and MCP does not offer a URL. `unknown` explains a name the registry does not have, such as an operation of a feature that is off; return `undefined` to keep the closest names. `caller` decides who is calling over HTTP:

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

`unknown` answers `registry.call`, and so HTTP. The CLI reports an unknown command and MCP an unknown tool before any operation is named.

## Results

`registry.call(name, input, ctx)` never throws for a failed operation. It returns a `Result`:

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

`changed` says what the call did, so a model does not have to guess:

- `"yes"`: a write ran.
- `"no"`: a read, a dry run, a handler that returned `unchanged(output, message)`, or a failure before the handler started.
- `"unknown"`: a write or destructive handler threw or timed out after it started. Check before you run it again. A handler that knows nothing changed throws an `OperationError` with `changed: "no"`.

A write or destructive operation needs a `report`, one sentence that becomes the `message`, so `message` is typed as `string` on its success when you call it by literal name or through the typed client; without one, `createRegistry` throws and shows a report to add. These are the examples above, run (`durationMs` left out):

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

A failure has a `code`, a `why` and, when there is one, a `fix`, in the shape of a [nostics](https://github.com/vercel-labs/nostics) diagnostic, so `readerly/nostics` can print it. Every code whocalls makes starts with `WHOCALLS_`. Your handler's own codes, such as `FLAG_NOT_FOUND`, pass through.

| Code                         | HTTP status | CLI exit code | When                                                                                                                                   |
| ---------------------------- | ----------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `WHOCALLS_UNKNOWN_OPERATION` | 404         | 2             | No operation has that name. The fix lists the closest names, unless your `unknown` explains it.                                        |
| `WHOCALLS_EXCLUDED`          | 404         | 2             | The operation is excluded for this caller. `why` is the reason.                                                                        |
| `WHOCALLS_INVALID_INPUT`     | 400         | 2             | The input failed validation. `issues` lists every problem.                                                                             |
| `WHOCALLS_READ_ONLY`         | 403         | 1             | Read-only mode, and the operation writes.                                                                                              |
| `WHOCALLS_NOT_ALLOWED`       | 403         | 1             | `allow` refused. `needs` says what the caller lacks.                                                                                   |
| `WHOCALLS_APPROVAL_REQUIRED` | 409         | 1             | No person approved this input. `approvalUrl` says where.                                                                               |
| `WHOCALLS_TIMEOUT`           | 504         | 1             | The handler passed its `timeoutMs`, or the registry's.                                                                                 |
| `WHOCALLS_FAILED`            | 500         | 1             | The handler threw something that is not an `OperationError`. Its text goes to `onCall` only, never to the caller.                      |
| `WHOCALLS_HOST_FAILED`       | 500         | 1             | Your `context`, `allow`, `approval.check`, `unknown` or `caller` threw. The error's message is not shown, because it may hold a token. |

When a caller has to act on a failure in code, such as show who holds a lock, the handler adds `details`, a JSON object: `new OperationError({ code, why, details: { holder } })`. It arrives as `result.failure.details` through every interface, the CLI's `--json` included. The CLI leaves it out of what a person reads.

An `OperationError` is written for the caller, so its `why`, `fix` and `details` reach every interface. The text of any other error may hold a query or a token, so `WHOCALLS_FAILED` says only that the operation failed unexpectedly, and [`onCall`](#counting-real-usage) gets the error.

A handler's own code gets exit code 1, and over HTTP the `status` its `OperationError` sets, as 404 for `FLAG_NOT_FOUND` above, or 500 without one. On the CLI, a name that matches no command is a usage error with `WHOCALLS_USAGE` and exit code 2, which is why the first two rows are 2.

The HTTP adapter adds failures of its own, in the same shape: 400 `WHOCALLS_INVALID_JSON`, 403 `WHOCALLS_FORBIDDEN_ORIGIN`, 404 `WHOCALLS_UNKNOWN_ROUTE`, 405 `WHOCALLS_METHOD_NOT_ALLOWED`, 413 `WHOCALLS_BODY_TOO_LARGE` and 415 `WHOCALLS_UNSUPPORTED_MEDIA_TYPE`.

## Read-only mode and `allow`

`allow` is one boundary for every interface. The registry's `allow` runs first, then the operation's own, when an adapter lists operations and again on every call, including a call to an operation the list hid. It returns `true` or `{ needs }`, or a promise of one when the permissions need a lookup, so `registry.list(ctx)` is async and every adapter awaits it. Load what you can in `context()` and read it from `ctx`.

Read-only mode is one filter in the same place. A call with `readOnly: true` refuses every operation whose kind is not `read`, unless its `readOnlyWhen(input)` is true, as in a dry run. The list drops the same operations, so list and call agree:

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

Set `readOnly` in the `context` of an adapter, or pass `--read-only` to the CLI. MCP does not list write tools in read-only mode.

### Why a tool is missing

When a model finds no tool for a job, `allow` or read-only mode is usually why: a context with no signed-in user, or without the role a write needs, gets no write tools. `registry.denied(ctx)` names each operation `list` leaves out for that context, with the `needs` its refusal gives. Every interface says the same:

- The MCP server adds the list to its `initialize` and `server/discover` instructions, after your own, so the model can tell the person what to ask for. The server above, with no `user` in its context, would say:

  ```text
  Find flags before you set one.

  Not listed for this session:
  - set_flag: needs a signed-in user.
  ```

- `describe_operation` and the catalog runners answer a hidden catalog operation with `WHOCALLS_NOT_ALLOWED` and its `needs`, and a name that is not in the catalog with `WHOCALLS_NOT_IN_CATALOG`.
- The HTTP manifest has `denied` next to `operations`: the same entries, each with `needs`.

A host whose `context()` leaves `user` out for an unauthenticated request sees every write in that list, which is the first thing to check when write tools vanish.

## Operations in another process

A console or a CLI often serves operations that run in the app's process, not its own. `createRemoteRegistry` from `whocalls/remote` reads the app's HTTP manifest and gives the local host the same `Registry`, so `createCli`, `createMcpServer` and `checkInterfaces` work on it unchanged. The manifest carries what the adapters read: kind, summary, description, the input's JSON Schema, the `mcp`, `cli` and `exclude` entries, and the hints. A call checks this caller's exclusions here, then posts the input to the app, where validation, `allow`, approval and the handler run, and returns the app's `Result` untouched, failures included.

Approval never travels in the input, and `confirmedByPerson` is never sent. When a person approves at the local CLI prompt, the `headers` function signs that exact request with a key the model cannot read; the app's `context` keeps the proof and its `approval.check` verifies it:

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

`call.inputHash` is the hash the app's check gets when its schema adds no defaults; send the input complete. A real proof also names the user and an expiry. `headers` runs for every request, including the manifest reads behind `list` and `denied`, so it is also where the signed session goes. A call waits 30 seconds (`timeoutMs`), and a `longRunning` operation as long as it takes. The CLI's `--timeout` replaces both. When the app cannot be reached, the call fails with `WHOCALLS_REMOTE_FAILED`. When the answer is not a `Result`, as from an authentication layer in front of the app, it fails with `WHOCALLS_BAD_RESPONSE`. Both have `changed: "unknown"` for a write, since the request may have reached it.

What stays in the app's process: `mcp.format`, `cli.format` and `readOnlyWhen`, which are functions. So the remote's text answers are the messages, and the CLI asks a person before a destructive dry run. The app's `allow` sees the caller `http`. A read-only call sends `whocalls-read-only: 1`, which the HTTP handler honours on any request, since it can only narrow what the context allows.

## The check

`checkInterfaces` compares the registry with what each interface serves, in both directions. Put it in a test. Each adapter has a `surface()` that lists what it serves, without running anything:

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

Assert `problems` is empty, for example `expect(problems).toEqual([])`. `matrix` is the table of every operation by interface:

<!-- output: check.matrix -->

```text
| operation   | cli         | mcp        | http        | ui         |
| ----------- | ----------- | ---------- | ----------- | ---------- |
| flags.find  | flags find  | find_flags | flags.find  | flags.find |
| flags.set   | flags set   | set_flag   | flags.set   | flags.set  |
| cache.clear | cache clear | excluded   | cache.clear | excluded   |
```

Without the `set_flag` tool and with no UI surface, the check says so:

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

These are the problem codes:

| Code                         | Severity | Meaning                                                                                                       |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `MISSING`                    | error    | An operation is neither reachable nor excluded on a caller the registry serves.                               |
| `EXCLUDED_BUT_SERVED`        | error    | An interface serves an operation the registry excludes for it.                                                |
| `UNKNOWN_ENTRY`              | error    | An interface serves a tool, command, route or action that maps to no operation and has no reason.             |
| `UNKNOWN_OPERATION`          | error    | An entry names an operation the registry does not have.                                                       |
| `NO_SURFACE`                 | error    | The registry serves a caller and the check got no surface for it.                                             |
| `MULTI_OPERATION_ACTION`     | warning  | A UI action reaches several writes, which suggests a missing job.                                             |
| `MCP_HINT_MISMATCH`          | error    | A tool's `readOnlyHint`, `destructiveHint`, `idempotentHint` or `openWorldHint` disagrees with its operation. |
| `MCP_OUTPUT_SCHEMA_MISMATCH` | error    | A tool's `outputSchema` is missing or differs from the one its operation's `output` makes.                    |
| `MCP_UNDESCRIBED_PROPERTY`   | warning  | A top-level input property of a tool has no description.                                                      |
| `MCP_TOO_MANY_TOOLS`         | warning  | The server lists more than 30 tools.                                                                          |
| `HANDLER_RAN`                | error    | From `checkBoundary`: a handler ran for a context that `allow` refuses.                                       |
| `NOT_REACHED`                | warning  | From `checkBoundary`: the probe's input failed validation, so `allow` was never reached.                      |

Pass `mcpToolList: checkMcpToolList` from [is-mcp-ok](https://github.com/words-with-agents/is-mcp-ok) in the options to add its findings.

### The boundary

`checkInterfaces` reads what is served. `checkBoundary` checks what happens on a call: it calls every write and destructive operation through each adapter you give it, with a context that `allow` refuses and no approval grant. It reports any call whose handler ran. Each adapter is built on a copy of the registry whose write handlers are probes and whose `approval.check` grants nothing, so nothing is written, nothing reaches `onCall`, and the registry itself is untouched while other requests use it.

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

`problems` is empty here. An adapter that ran a handler without going through `registry.call` would get a `HANDLER_RAN`.

### The matrix

`formatMatrix(registry)` returns the table above. The `whocalls` binary prints it for a module that exports a registry as `registry` or as its default export:

```sh
npx whocalls ./src/registry.ts
```

A `.ts` module needs a Node that strips types: 22.18 or later, or 22.6 to 22.17 with `NODE_OPTIONS=--experimental-strip-types`. Otherwise point it at a built `.js` file. On a Node that cannot run the file, it fails with `WHOCALLS_NO_TYPESCRIPT`, or `WHOCALLS_TYPESCRIPT_SYNTAX` for an enum, a namespace or a parameter property, and the fix says which of these to do. `--json` prints it in a JSON envelope.

### Interfaces written by hand

When the CLI, the server or the API is not made by whocalls, turn what it serves into entries with `mcpSurface` (from a `tools/list` result), `cliSurface` (a list of commands), `httpSurface` (the manifest) and `uiSurface` (a scan). The check treats them like the adapters' own:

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

An entry that lives on one interface only, such as a tool that reaches no operation, says why with `{ id, only: reason }`.

To build the tools of a server written by hand, `toolOf(operation)` from `whocalls/mcp` returns the tool `createMcpServer` lists for it, with its name, title, description, input schema and hints (`undefined` only for an operation that does not declare `mcp.tool`), and `toolHints(operation)` the hints alone. Tools built from them pass the shape rules of the check.

## What the UI calls

A UI is the hardest interface to check, because nothing lists what it calls. whocalls reads the source for calls through the typed client.

<!-- example: scan.ts -->

```ts
import { scanClientCalls } from "whocalls/vite";

// File names are relative to `root`. A file with no call is left out.
export const scan = scanClientCalls({ root: import.meta.dirname, include: ["ui"] });
```

<!-- output: scan.scan -->

```json
{ "ui/flags.ts": ["flags.find", "flags.set"] }
```

The Vite plugin runs the same scan at each build and writes it to `.whocalls/ui.json`, which your test reads and passes to `uiSurface`:

<!-- example: vite-plugin.ts -->

```ts
import { whocallsUi } from "whocalls/vite";

export default {
  // At each build it writes the scan to .whocalls/ui.json, for `uiSurface` in your test.
  plugins: [whocallsUi({ include: ["src"], client: ["client", "api"] })],
};
```

`include` lists the directories to read under the project root, recursively (default `["src"]`), and `client` the identifiers the typed client is held in (default `["client"]`). It reads `.ts`, `.tsx`, `.js`, `.vue`, `.svelte` and the other script extensions, and skips `node_modules`, `dist` and `.git`.

The scan reads text and has no parser. It recognises:

- `client.flags.set(…)`, a chain of at least two segments and a call, across line breaks and with `?.`. A segment with a hyphen is read in brackets: `client["app-env"].set(…)`.
- `client.call("flags.set", …)` with a quoted name.

It cannot see a name built at run time, a client passed around under another identifier, a hand-written `fetch`, or a call made through a helper in another file. It counts calls inside comments, and it cannot tell the actions in one file apart, so `uiSurface` makes one action per file. Anything it reads that is not an operation, such as `client.value.toString()`, shows up as `UNKNOWN_OPERATION` in the check: rename the client or the object.

### Counting real usage

The check says what is served. `onCall` says what is used. It runs, awaited, after every call, with the interface, the user and actor, the parent operation for a nested call, the `Result`, and as `error` what the handler threw when it was not an `OperationError`. An error in `onCall` itself is swallowed.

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

<!-- output: usage.usage -->

```json
{ "ui flags.find": 2, "mcp flags.find": 1 }
```

An operation that no interface calls for a month is a candidate to remove, and one with no UI calls may not need that exclusion.

## What it does not do

- It does not authenticate. You do that before the adapter, and pass the person in `context()`.
- It does not host a transport. `fetch` and `stdio` give you handlers; you mount them on your server, Worker or process.
- It does not write an OpenAPI document. `GET <base>` lists operations with their JSON Schemas, and that is all.
- It does not derive MCP tools from operations, and never will.

## License

[MIT](LICENSE)
