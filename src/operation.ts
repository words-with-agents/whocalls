import type { StandardJSONSchemaV1, StandardSchemaV1 } from "./standard-schema.ts";

export type Kind = "read" | "write" | "destructive";
export type Caller = "cli" | "mcp" | "http" | "ui" | (string & {});

export interface CallContext<App = unknown> {
  caller: Caller;
  app: App;
  /** The person responsible. */
  user?: { id: string; name?: string };
  /** The agent or program acting for them. */
  actor?: { id: string; kind: "agent" | "program"; name?: string };
  readOnly?: boolean;
  signal?: AbortSignal;
  /** How long `allow` and then the handler may each take, in milliseconds, in place of every other limit. Only the CLI's `--timeout` sets it. */
  timeoutMs?: number;
  /** Set only by an adapter that asked a person directly, such as the CLI prompt in a terminal. */
  confirmedByPerson?: boolean;
}

export interface RunContext<App = unknown> extends CallContext<App> {
  /** Aborts on the caller's abort or the timeout, until the call settles. Work left running needs a signal of the host's, from `app`. */
  signal: AbortSignal;
  /** Runs another operation through the same pipeline and context, and returns its output or throws its failure as an `OperationError`. */
  call<Output, Accepts>(
    operation: Operation<App, unknown, Output, string, Accepts>,
    input: Accepts,
  ): Promise<Output>;
  call(name: string, input: unknown): Promise<unknown>;
}

export interface Failure {
  /** `WHOCALLS_*` or the handler's own. */
  code: string;
  why: string;
  fix?: string;
  docs?: string;
  needs?: string;
  approvalUrl?: string;
  issues?: { path: string; message: string }[];
  /** The HTTP status for a handler's own code, such as 404 for something that does not exist. Codes whocalls makes have theirs. */
  status?: number;
  /** What a caller needs to act on the failure beyond the text, such as who holds a lock. A JSON object. */
  details?: Record<string, unknown>;
}

export type Result<Output = unknown> =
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

/** The `Result` of an operation of this kind: a write or destructive one has a `report`, so its success has a message. */
export type ResultOf<Output, K> = [K] extends ["write" | "destructive"]
  ? Result<Output> & ({ ok: true; message: string } | { ok: false })
  : Result<Output>;

/** What `allow` answers: `true`, or what the caller lacks. */
export type Verdict = true | { needs: string };

// `format` is a method, so its parameter stays bivariant, as `run`'s does below.
export type McpEntry<Output = unknown> =
  | {
      tool: string;
      title: string;
      /** The tool result's text for a successful call, in place of the message or the output as JSON. */
      format?(output: Output): string;
    }
  | { via: string }
  | { catalog: true; format?(output: Output): string };

export interface CliEntry<Output = unknown> {
  /** The command words. Defaults to the name's segments: `app-env.set` is `app-env set`. */
  command?: string[];
  /** Input properties taken in order from the words after the command. */
  positional?: string[];
  /** The command's group, its words without the last, runs it too: `mytool flags` for `flags list`. One per group. */
  default?: true;
  /** What a successful call prints, in place of the message or the output as JSON. `--json` still prints the `Result`. */
  format?(output: Output): string;
  /** The exit code of a successful call whose answer means "no", such as 1 for a check that found nothing linked. Defaults to 0. */
  exitCode?(output: Output): number;
}

// A method signature keeps the parameter bivariant, so an operation with a typed input still
// fits `Operation<App>` in a registry's list.
type InputPredicate<Input> = { check(input: Input): boolean }["check"];

export interface OperationDefinition<App, Input, Output, Accepts = Input> {
  /** Lowercase segments joined by dots: `flags.set`, `teams.members.invite`. At least two segments. */
  name: string;
  kind: Kind;
  /** One line for lists: CLI command tables, the MCP catalog search. Defaults to the first sentence of `description`. */
  summary?: string;
  /** When to use it, its side effects and when it declines. CLI `--help` and the MCP tool description. */
  description: string;
  input: StandardSchemaV1<Accepts, Input> & StandardJSONSchemaV1<Accepts, Input>;
  /**
   * The schema of what `run` returns. It types the output, and MCP and HTTP publish it as
   * `outputSchema`. It is a contract for callers: the registry does not validate the output against it.
   */
  output?: StandardSchemaV1<unknown, Output> & StandardJSONSchemaV1<unknown, Output>;
  run(input: Input, ctx: RunContext<App>): Output | Promise<Output>;
  /** One sentence on what happened, for people and models. Required for write and destructive. */
  report?(output: Output, input: Input): string;
  /** Called with no input to list, with the input to call. Return `true`, or what the caller lacks. It may be async, to read permissions it has to look up. */
  allow?(ctx: CallContext<App>, input?: Input): Verdict | Promise<Verdict>;
  /** `"person"`, or a predicate on the input, for operations a person must approve outside the model. */
  approval?: "person" | InputPredicate<Input>;
  /** A call with this input writes nothing, such as a dry run. */
  readOnlyWhen?(input: Input): boolean;
  idempotent?: boolean;
  /** A write that only adds, such as a new note, and never overwrites or deletes. MCP serves it with `destructiveHint: false`. Only on `write`. */
  additive?: true;
  /** Stops the handler after this many milliseconds, in place of the registry's `timeoutMs`. `allow` gets as long before it. */
  timeoutMs?: number;
  /**
   * It can take minutes. The registry's default `timeoutMs` and a remote registry's request limit
   * do not apply to its handler, and MCP and the CLI tell the caller to wait for it.
   */
  longRunning?: true;
  /** `true` when it reaches outside the app, such as a third-party API; `false` when it stays inside. MCP serves it as `openWorldHint`. */
  openWorld?: boolean;
  mcp?: McpEntry<Output>;
  /** This operation's HTTP route. Not with `exclude.http`. */
  http?: {
    /** Largest request body in bytes for this route, in place of the handler's `maxBytes`. */
    maxBytes?: number;
    /** Success status, 200 to 299 except 204 and 205. Defaults to 200. Use 202 for queued work. */
    status?: number;
  };
  cli?: CliEntry<Output>;
  /** Reason per caller that does not get this operation. */
  exclude?: Partial<Record<Caller, string>>;
}

/**
 * A defined operation. `Input` is what the handler receives after validation, `Accepts` what a
 * caller sends before it, which differs when the schema has defaults or transforms.
 */
export interface Operation<
  App = unknown,
  Input = unknown,
  Output = unknown,
  Name extends string = string,
  Accepts = unknown,
> extends OperationDefinition<App, Input, Output, Accepts> {
  name: Name;
  summary: string;
}

// A tool in the definition stays known to `toolOf`, which would otherwise return `McpTool | undefined`.
// Only `tool` is inferred: a `format` needs `Output` for its context, so the whole entry cannot be.
type Declared<Tool extends string> = [Tool] extends [never]
  ? unknown
  : // A `string` is a definition spread from an operation whose entry may be any of the three.
    string extends Tool
    ? unknown
    : { mcp: { tool: string; title: string } };

export function defineOperation<App = unknown>(): <
  const Name extends string,
  const K extends Kind,
  Input,
  Output,
  Accepts = Input,
  const Tool extends string = never,
>(
  definition: OperationDefinition<App, Input, Output, Accepts> & {
    name: Name;
    kind: K;
    mcp?: { tool?: Tool };
  } & Declared<Tool>,
) => Operation<App, Input, Output, Name, Accepts> & { kind: K } & Declared<Tool> {
  return (definition) => ({
    ...definition,
    summary: definition.summary ?? firstSentence(definition.description),
  });
}

function firstSentence(text: string): string {
  return (/^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text).trim();
}

/** Thrown by a handler to fail with its own code. `changed: "no"` says a write handler changed nothing before it threw. */
export class OperationError extends Error {
  readonly failure: Failure;
  readonly changed: "no" | undefined;

  constructor(init: Failure & { changed?: "no" }) {
    super(init.why);
    const { status } = init;
    // A status outside 4xx and 5xx would tell an HTTP client that a failed call succeeded.
    if (status !== undefined && !(Number.isInteger(status) && status >= 400 && status <= 599)) {
      throw new RangeError(
        `OperationError status ${status} is not an HTTP error status, 400 to 599.`,
      );
    }
    this.name = "OperationError";
    const { changed, ...failure } = init;
    this.failure = failure;
    this.changed = changed;
  }
}

/** Thrown by `createRegistry` when a definition breaks a rule of the design. */
export class OperationDefinitionError extends Error {
  readonly operation: string | undefined;

  constructor(operation: string | undefined, message: string) {
    super(operation ? `${operation}: ${message}` : message);
    this.name = "OperationDefinitionError";
    this.operation = operation;
  }
}

export class Unchanged<Output> {
  readonly output: Output;
  readonly message: string | undefined;

  constructor(output: Output, message: string | undefined) {
    this.output = output;
    this.message = message;
  }
}

/**
 * Returned by a write handler that found nothing to do: the call reports `changed: "no"`, and
 * `message`, when given, replaces the `report` sentence.
 */
export function unchanged<Output>(output: Output, message?: string): Output {
  // Typed as the output so the handler's return type stays its output; the registry unwraps it.
  return new Unchanged(output, message) as Output;
}
