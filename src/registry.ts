import { ReadTimeout } from "./adapter.ts";
import { CATALOG_TOOLS } from "./interfaces.ts";
import {
  OperationDefinitionError,
  OperationError,
  Unchanged,
  type CallContext,
  type Caller,
  type Failure,
  type Kind,
  type Operation,
  type Result,
  type ResultOf,
  type RunContext,
  type Verdict,
} from "./operation.ts";

export interface ApprovalRequest<App = unknown> {
  operation: string;
  /** SHA-256, in hex, of the operation name, a line break and the validated input as JSON with sorted keys. */
  inputHash: string;
  input: unknown;
  ctx: CallContext<App>;
}

export interface CallEvent {
  caller: Caller;
  user?: CallContext["user"];
  actor?: CallContext["actor"];
  /** The operation whose handler made this call through `ctx.call`. */
  parent?: string;
  result: Result;
  /**
   * What the handler or `report` threw when it was not an `OperationError`. Only the host gets it:
   * the caller's failure says that the operation failed, since the text may hold a secret.
   */
  error?: unknown;
}

export interface RegistryOptions<App = unknown> {
  /** The tool's name: the CLI binary, the MCP server name. */
  name: string;
  /** The tool's version: `--version` on the CLI, `serverInfo` on MCP. */
  version: string;
  /** The interfaces this tool serves. An operation must be reachable or excluded on each. */
  callers: Caller[];
  /** Runs before every operation's own `allow`. It may be async. */
  allow?(ctx: CallContext<App>, operation: Operation<App>): Verdict | Promise<Verdict>;
  approval?: {
    /**
     * True when a person approved this exact request. The host stores and consumes grants. False asks
     * for an approval, and a `Failure` refuses with the host's own code, why, fix and HTTP status.
     * Read the approval from `ctx`, never from `input`, which a model writes.
     */
    check(request: ApprovalRequest<App>): boolean | Failure | Promise<boolean | Failure>;
    /** Where a signed-in person approves it. Returned in the failure, and by MCP as URL elicitation. */
    url?(request: ApprovalRequest<App>): string | Promise<string>;
  };
  /** Explains a name the registry does not have, such as an operation of a feature that is off. `undefined` keeps the closest names. */
  unknown?(name: string): { why: string; fix?: string } | undefined;
  /**
   * Called after every call, for usage counts and audit (whoacted), in finish order among nested calls.
   * The outermost caller waits for nested writes until their enclosing deadlines and always waits
   * for its own write. Up to eight nested writes can run at once. Errors here are swallowed.
   */
  onCall?(event: CallEvent): void | Promise<void>;
  /**
   * The limit for an operation without its own `timeoutMs`, and for reading what the caller may use.
   * `allow` and the handler each get all of it. A `longRunning` handler has none unless it sets its own.
   */
  timeoutMs?: number;
  docs?(code: string): string | undefined;
}

export interface Registry<App = unknown, Ops extends readonly Operation[] = readonly Operation[]> {
  readonly operations: Ops;
  readonly options: RegistryOptions<App>;
  /** A literal operation name checks the input and types the output. */
  call<const Name extends Ops[number]["name"]>(
    name: Name,
    input: InputMap<Ops>[Name],
    ctx: CallContext<App>,
  ): Promise<ResultOf<OutputMap<Ops>[Name], KindMap<Ops>[Name]>>;
  /** A name known only as a `string` takes any input. */
  call<Name extends string>(
    name: Name & ([string] extends [Name] ? unknown : never),
    input: unknown,
    ctx: CallContext<App>,
  ): Promise<Result>;
  /** The operations served to `ctx.caller` that `allow` permits without input. */
  list(ctx: CallContext<App>): Promise<Operation<App>[]>;
  /** The operations served to `ctx.caller` that `list` leaves out, each with what the caller needs for it. */
  denied(ctx: CallContext<App>): Promise<Denied<App>[]>;
  get(name: string): Ops[number] | undefined;
}

export interface Denied<App = unknown> {
  operation: Operation<App>;
  /** What `allow` said the caller lacks, or "a session that can write" in read-only mode. */
  needs: string;
}

/** Each operation of a registry type, as a union. */
export type RegistryOperation<R> = R extends Registry<unknown, infer Ops> ? Ops[number] : never;
/** The operation names of a registry type. */
export type OperationName<R> = RegistryOperation<R>["name"];
/** What a caller sends to the named operation, before validation. */
export type OperationInput<R, Name extends OperationName<R>> = NonNullable<
  Extract<RegistryOperation<R>, { name: Name }>["input"]["~standard"]["types"]
>["input"];
/** What the named operation returns in `output`. */
export type OperationOutput<R, Name extends OperationName<R>> = Awaited<
  ReturnType<Extract<RegistryOperation<R>, { name: Name }>["run"]>
>;

// By name, so a `Registry` with the default operations resolves to plain `unknown` and a typed
// registry stays assignable to it.
type InputMap<Ops extends readonly Operation[]> = {
  [O in Ops[number] as O["name"]]: NonNullable<O["input"]["~standard"]["types"]>["input"];
};
type OutputMap<Ops extends readonly Operation[]> = {
  [O in Ops[number] as O["name"]]: Awaited<ReturnType<O["run"]>>;
};

type KindMap<Ops extends readonly Operation[]> = {
  [O in Ops[number] as O["name"]]: O["kind"];
};

type AppOf<Ops extends readonly Operation[]> = Ops[number] extends {
  run(input: never, ctx: RunContext<infer App>): unknown;
}
  ? App
  : never;

export interface AccessPartition<App = unknown> {
  listed: Operation<App>[];
  denied: Denied<App>[];
}

export interface RegistryAccess<App = unknown> {
  partition(
    ctx: CallContext<App>,
    filter?: (op: Operation<App>) => boolean,
  ): Promise<AccessPartition<App>>;
  check?(ctx: CallContext<App>, op: Operation<App>): Promise<Verdict | undefined>;
}

const registryAccess = new WeakMap<Registry<never>, RegistryAccess<never>>();

export function registerRegistryAccess<App>(
  registry: Registry<App>,
  access: RegistryAccess<App>,
): void {
  registryAccess.set(registry, access);
}

function accessFor<App>(registry: Registry<App>): RegistryAccess<App> | undefined {
  return registryAccess.get(registry);
}

export async function partitionRegistry<App>(
  registry: Registry<App>,
  ctx: CallContext<App>,
  filter?: (op: Operation<App>) => boolean,
): Promise<AccessPartition<App>> {
  const access = accessFor(registry);
  if (access) return access.partition(ctx, filter);
  const [listed, denied] = await Promise.all([registry.list(ctx), registry.denied(ctx)]);
  if (!filter) return { listed, denied };
  return {
    listed: listed.filter(filter),
    denied: denied.filter(({ operation }) => filter(operation)),
  };
}

export async function listRegistry<App>(
  registry: Registry<App>,
  ctx: CallContext<App>,
  filter?: (op: Operation<App>) => boolean,
): Promise<Operation<App>[]> {
  const access = accessFor(registry);
  if (access) return (await access.partition(ctx, filter)).listed;
  const listed = await registry.list(ctx);
  return filter ? listed.filter(filter) : listed;
}

export async function deniedRegistry<App>(
  registry: Registry<App>,
  ctx: CallContext<App>,
  filter?: (op: Operation<App>) => boolean,
): Promise<Denied<App>[]> {
  const access = accessFor(registry);
  if (access) return (await access.partition(ctx, filter)).denied;
  const denied = await registry.denied(ctx);
  return filter ? denied.filter(({ operation }) => filter(operation)) : denied;
}

export async function checkRegistryAccess<App>(
  registry: Registry<App>,
  ctx: CallContext<App>,
  op: Operation<App>,
  filter?: (candidate: Operation<App>) => boolean,
): Promise<Verdict | undefined> {
  const access = accessFor(registry);
  if (access?.check) return access.check(ctx, op);
  const partition = await access?.partition(ctx, filter);
  const listed = partition?.listed ?? (await listRegistry(registry, ctx, filter));
  if (listed.some((candidate) => candidate.name === op.name)) return true;
  const denied = partition?.denied ?? (await deniedRegistry(registry, ctx, filter));
  const hit = denied.find(({ operation }) => operation.name === op.name);
  return hit ? { needs: hit.needs } : undefined;
}

// The sender picks how many values are wrong and how long a record's keys are, and each issue repeats
// its whole path, so without both limits a small input gets an answer hundreds of times its size.
const MAX_ISSUES = 100;
const MAX_PATH = 1000;

// Under 10, a common size for a connection pool, so that one job leaves connections for the queries of
// its own handler and of other requests.
const MAX_AUDIT_WRITES = 8;

/** The `onCall` writes an outermost call and its nested calls have in flight. */
interface AuditWrites {
  pending: Set<Promise<void>>;
  drained?: boolean;
  active: number;
  queue: (() => void)[];
  /** With this many in flight, a nested call waits for its own. */
  limit: number;
}

export function createRegistry<const Ops extends readonly Operation[]>(
  operations: Ops,
  options: RegistryOptions<AppOf<Ops>>,
): Registry<AppOf<Ops>, Ops> {
  type App = AppOf<Ops>;
  assertDefinitions(operations, options);
  const byName = new Map<string, Operation<App>>(operations.map((op) => [op.name, op]));

  /** Not async, so `permission` can tell an answer it has from one it must wait for. */
  function allowed(
    ctx: CallContext<App>,
    op: Operation<App>,
    input?: unknown,
  ): Verdict | Promise<Verdict> {
    return answered(options.allow?.(ctx, op), (verdict) =>
      verdict === true
        ? answered(input === undefined ? op.allow?.(ctx) : op.allow?.(ctx, input), (own) => own)
        : verdict,
    );
  }

  async function call(
    name: string,
    input: unknown,
    ctx: CallContext<App>,
    parent?: string,
    audit: AuditWrites = { pending: new Set(), active: 0, queue: [], limit: MAX_AUDIT_WRITES },
    deadline = Infinity,
  ): Promise<Result> {
    let unexpected: unknown;
    const result = await pipeline(name, input, ctx, parent, audit, deadline, (error) => {
      unexpected = error;
    });
    const hook = options.onCall?.bind(options);
    const landed =
      hook &&
      track(
        hook,
        {
          caller: ctx.caller,
          user: ctx.user,
          actor: ctx.actor,
          parent,
          result,
          error: unexpected,
        },
        audit,
        deadline,
      );
    if (parent === undefined) {
      // Nobody waits after this, so a nested call the handler left running waits for its own write.
      audit.limit = 0;
      // A freed slot can start a queued timeout audit while we wait.
      while (audit.pending.size) await Promise.all(audit.pending);
      audit.drained = true;
    } else if (audit.active >= audit.limit) {
      await landed;
    }
    return result;
  }

  async function pipeline(
    name: string,
    input: unknown,
    ctx: CallContext<App>,
    parent: string | undefined,
    audit: AuditWrites,
    /** When the time limit of the calls around this one passes, on the `performance.now()` clock. */
    deadline: number,
    onUnexpected: (error: unknown) => void,
  ): Promise<Result> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const fail = (changed: "no" | "unknown", failure: Failure): Result => {
      const docs = failure.docs ?? options.docs?.(failure.code);
      return {
        ok: false,
        operation: name,
        changed,
        failure: docs ? { ...failure, docs } : failure,
        durationMs: elapsed(),
      };
    };

    const op = byName.get(name);
    if (!op) {
      const explained = options.unknown?.(name) ?? {
        why: `${options.name} has no operation named "${name}".`,
        fix: `Use one of: ${closest(name, [...byName.keys()]).join(", ")}.`,
      };
      return fail("no", { code: "WHOCALLS_UNKNOWN_OPERATION", ...explained });
    }

    // A nested call skips the exclusion: `via` and jobs reach operations their caller cannot call directly.
    const excluded = parent === undefined ? exclusionOf(op, ctx.caller) : undefined;
    if (excluded) return fail("no", { code: "WHOCALLS_EXCLUDED", why: excluded });

    const validation = await op.input["~standard"].validate(input);
    if (validation.issues) {
      const total = validation.issues.length;
      const issues = validation.issues.slice(0, MAX_ISSUES).map((issue) => {
        const path = (issue.path ?? [])
          .map((segment) => String(typeof segment === "object" ? segment.key : segment))
          .join(".");
        return {
          path: path.length > MAX_PATH ? `${path.slice(0, MAX_PATH)}…` : path,
          message: issue.message,
        };
      });
      return fail("no", {
        code: "WHOCALLS_INVALID_INPUT",
        why: `${name} rejected its input: ${total > MAX_ISSUES ? `${total} issues, of which these are the first ${MAX_ISSUES}: ` : ""}${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}.`,
        fix: "Correct each field in `issues` and call again.",
        issues,
      });
    }
    const value = validation.value;

    const writesNothing = op.kind === "read" || op.readOnlyWhen?.(value) === true;
    if (ctx.readOnly && !writesNothing) {
      return fail("no", {
        code: "WHOCALLS_READ_ONLY",
        why: `${name} is a ${op.kind} operation and this call is read-only.`,
        fix: "Ask a person to run it from a session that can write.",
      });
    }

    // A nested call still runs: a handler that was cancelled may be releasing a lock or undoing a step.
    const stop = parent === undefined ? ctx.signal : undefined;
    const cancelled = () => stop?.aborted === true;

    let verdict: Verdict;
    try {
      verdict = await permission(allowed(ctx, op, value), name, permissionLimit(ctx, op), stop);
    } catch (error) {
      if (cancelled()) return fail("no", cancelledFailure(name));
      if (error instanceof ReadTimeout) return fail("no", error.failure);
      throw error;
    }
    if (verdict !== true) {
      return fail("no", {
        code: "WHOCALLS_NOT_ALLOWED",
        why: `${ctx.user?.name ?? ctx.user?.id ?? "This caller"} may not run ${name}.`,
        fix: `It needs ${verdict.needs}.`,
        needs: verdict.needs,
      });
    }

    // Here too, so a call cancelled during `allow` does not use up a person's approval.
    if (cancelled()) return fail("no", cancelledFailure(name));

    const needsApproval =
      op.approval === "person" || (typeof op.approval === "function" && op.approval(value));
    if (needsApproval && !ctx.confirmedByPerson) {
      const request: ApprovalRequest<App> = {
        operation: name,
        inputHash: await hashInput(name, value),
        input: value,
        ctx,
      };
      if (cancelled()) return fail("no", cancelledFailure(name));
      const verdict = await options.approval?.check(request);
      if (cancelled()) return fail("no", cancelledFailure(name));
      // `OperationError` holds the rule for a host's own `status`, here as for a handler's failure.
      if (typeof verdict === "object") return fail("no", new OperationError(verdict).failure);
      if (verdict !== true) {
        const approvalUrl = await options.approval?.url?.(request);
        if (cancelled()) return fail("no", cancelledFailure(name));
        return fail("no", {
          code: "WHOCALLS_APPROVAL_REQUIRED",
          why: `${name} needs a person's approval for this input.`,
          fix: approvalUrl
            ? `Ask a person to approve it at ${approvalUrl}, then call again with the same input.`
            : "Ask a person to approve it, then call again with the same input.",
          ...(approvalUrl ? { approvalUrl } : {}),
        });
      }
    }

    if (cancelled()) return fail("no", cancelledFailure(name));

    const controller = new AbortController();
    const { signal } = controller;
    // A nested call keeps its own limits: this call's timer already bounds it.
    const nested = { ...ctx, signal, timeoutMs: undefined };
    const runCtx: RunContext<App> = {
      ...nested,
      call: async (target: string | Operation<App>, nestedInput: unknown) => {
        // Permission and approval hooks may still be waiting when this handler returns.
        const child = new AbortController();
        follow(signal, child);
        try {
          const result = await call(
            typeof target === "string" ? target : target.name,
            nestedInput,
            { ...nested, signal: child.signal },
            name,
            audit,
            nestedDeadline,
          );
          if (result.ok) return result.output;
          throw new OperationError(result.failure);
        } finally {
          unfollow(signal, child);
        }
      },
    };

    const limit = ctx.timeoutMs ?? op.timeoutMs ?? (op.longRunning ? undefined : options.timeoutMs);
    const nestedDeadline = Math.min(deadline, performance.now() + (limit ?? Infinity));
    let raw: unknown;
    const source = ctx.signal && parent === undefined ? relay(ctx.signal) : ctx.signal;
    if (source) follow(source, controller);
    try {
      raw = await withTimeout((async () => op.run(value, runCtx))(), limit, controller);
    } catch (error) {
      const changed = writesNothing ? "no" : "unknown";
      if (error instanceof TimedOut) {
        return fail(changed, {
          code: "WHOCALLS_TIMEOUT",
          why: `${name} did not finish within its ${limit} ms limit and was stopped after ${elapsed()} ms.`,
          fix:
            changed === "unknown"
              ? "Check what it changed before calling again."
              : "Call again with a narrower input.",
        });
      }
      if (error instanceof OperationError) {
        return fail(writesNothing ? "no" : (error.changed ?? "unknown"), error.failure);
      }
      onUnexpected(error);
      return fail(changed, {
        code: "WHOCALLS_FAILED",
        why: `${name} failed unexpectedly.`,
        fix:
          changed === "unknown"
            ? "Check what it changed before calling again."
            : "Call again; if it fails the same way, report it.",
      });
    } finally {
      unfollow(source, controller);
    }

    const kept = raw instanceof Unchanged ? raw : undefined;
    const output: unknown = kept ? kept.output : raw;
    let message: string | undefined;
    try {
      message = kept?.message ?? op.report?.(output, value);
    } catch (error) {
      onUnexpected(error);
      // The handler already ran, so a throwing report must not read as "nothing changed".
      return fail(writesNothing || kept ? "no" : "unknown", {
        code: "WHOCALLS_FAILED",
        why: `${name} ran, and its report failed unexpectedly.`,
        fix: "Check what it changed before calling again.",
      });
    }
    return {
      ok: true,
      operation: name,
      changed: writesNothing || kept ? "no" : "yes",
      output,
      ...(message === undefined ? {} : { message }),
      durationMs: elapsed(),
    };
  }

  // A `longRunning` operation gets the registry's limit here: only its handler takes long.
  function permissionLimit(ctx: CallContext<App>, op: Operation<App>): number | undefined {
    return ctx.timeoutMs ?? op.timeoutMs ?? options.timeoutMs;
  }

  function verdictOf(ctx: CallContext<App>, op: Operation<App>): Verdict | Promise<Verdict> {
    if (ctx.readOnly && op.kind !== "read" && !op.readOnlyWhen) {
      return { needs: "a session that can write" };
    }
    return allowed(ctx, op);
  }

  /** Each operation served to `ctx.caller`, with whether it may be called without input. */
  async function verdicts(
    ctx: CallContext<App>,
    filter?: (op: Operation<App>) => boolean,
  ): Promise<[Operation<App>, Verdict][]> {
    const served: Operation<App>[] = [];
    for (const op of operations) {
      if (exclusionOf(op, ctx.caller) === undefined && (!filter || filter(op))) {
        served.push(op);
      }
    }
    // Side by side: an async `allow` may look permissions up once per operation.
    const asked = Promise.all(
      served.map(async (op): Promise<[Operation<App>, Verdict]> => [op, await verdictOf(ctx, op)]),
    );
    // Not each operation's own `timeoutMs`: one short limit would fail the whole list.
    return permission(asked, "the list", ctx.timeoutMs ?? options.timeoutMs, ctx.signal);
  }

  async function partition(
    ctx: CallContext<App>,
    filter?: (op: Operation<App>) => boolean,
  ): Promise<AccessPartition<App>> {
    const listed: Operation<App>[] = [];
    const denied: Denied<App>[] = [];
    for (const [op, verdict] of await verdicts(ctx, filter)) {
      if (verdict === true) listed.push(op);
      else denied.push({ operation: op, needs: verdict.needs });
    }
    return { listed, denied };
  }

  async function check(ctx: CallContext<App>, op: Operation<App>): Promise<Verdict | undefined> {
    if (exclusionOf(op, ctx.caller) !== undefined) return undefined;
    return permission(verdictOf(ctx, op), op.name, permissionLimit(ctx, op), ctx.signal);
  }

  const registry: Registry<App, Ops> = {
    operations,
    options,
    // The pipeline validates the input the overload types, so its result is the typed one.
    call: ((name: string, input: unknown, ctx: CallContext<App>) =>
      call(name, input, ctx)) as Registry<App, Ops>["call"],
    async list(ctx) {
      return (await partition(ctx)).listed;
    },
    async denied(ctx) {
      return (await partition(ctx)).denied;
    },
    get: (name) => byName.get(name),
  };
  registerRegistryAccess(registry, { partition, check });
  return registry;
}

/**
 * The caller can stop waiting at its deadline, but only a settled write frees a connection.
 * The outermost write needs its own slot so hung nested writes cannot block it.
 */
function track(
  hook: (event: CallEvent) => void | Promise<void>,
  event: CallEvent,
  audit: AuditWrites,
  deadline: number,
): Promise<void> | undefined {
  const { pending, queue } = audit;
  const nested = event.parent !== undefined;
  const queuedTimeout =
    nested &&
    audit.active >= MAX_AUDIT_WRITES &&
    !event.result.ok &&
    event.result.failure.code === "WHOCALLS_TIMEOUT";
  const late = audit.limit === 0;
  const landed = write();
  async function write(): Promise<void> {
    if (nested) {
      if (audit.active < MAX_AUDIT_WRITES) audit.active++;
      else {
        await new Promise<void>((resolve) => queue.push(resolve));
        // Expired writes may never free a slot. Only wait once this audit starts.
        if (queuedTimeout && !audit.drained) waitForAudit(landed, pending, deadline);
      }
    }
    try {
      await hook(event);
    } catch {
      // Audit and counters must not change the result the caller gets.
    } finally {
      if (nested) {
        const next = queue.shift();
        if (next) next();
        else audit.active--;
      }
    }
  }
  if (queuedTimeout) return;
  if (!late) waitForAudit(landed, pending, deadline);
  return landed;
}

function waitForAudit(landed: Promise<void>, pending: Set<Promise<void>>, deadline: number): void {
  const waited: Promise<void> = new Promise<void>((resolve) => {
    // `setTimeout` runs an infinite delay at once.
    const timer =
      deadline === Infinity ? undefined : setTimeout(resolve, deadline - performance.now());
    void landed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  }).then(() => void pending.delete(waited));
  pending.add(waited);
}

export function cancelledFailure(name: string): Failure {
  return {
    code: "WHOCALLS_CANCELLED",
    why: `${name} was cancelled before it started.`,
    fix: "Call again if you still want it. An approval that works once may need a person again.",
  };
}

/** Why `caller` cannot call `op` directly, or `undefined` when it can. */
export function exclusionOf(op: Operation<never>, caller: Caller): string | undefined {
  const reason = op.exclude?.[caller];
  if (reason !== undefined) return reason;
  if (caller === "mcp" && op.mcp && "via" in op.mcp) {
    return `${op.name} is not an MCP tool: it runs inside ${op.mcp.via}, so call that instead.`;
  }
  return undefined;
}

/** The CLI command words of an operation. */
export function commandOf(op: Operation<never>): string[] {
  return op.cli?.command ?? op.name.split(".");
}

/** The running calls each signal stops. */
const running = new WeakMap<AbortSignal, Set<AbortController>>();
/** The signal a finished call followed, for the calls its handler left running or makes later. */
const inherited = new WeakMap<AbortSignal, AbortSignal | null>();

// A private dependent signal sees real aborts even if a caller stops event propagation.
// Share it across calls since AbortSignal.any has no way to detach from a long-lived source.
const relays = new WeakMap<AbortSignal, AbortSignal>();

const relaySignals = new WeakSet<AbortSignal>();

function relay(signal: AbortSignal): AbortSignal {
  let shared = relays.get(signal);
  if (!shared) {
    shared = AbortSignal.any([signal]);
    relays.set(signal, shared);
    relaySignals.add(shared);
  }
  return shared;
}

function sourceOf(signal: AbortSignal | undefined): AbortSignal | undefined {
  while (signal && !signal.aborted) {
    const next = inherited.get(signal);
    if (next === undefined) break;
    signal = next ?? undefined;
  }
  return signal;
}

function follow(signal: AbortSignal, call: AbortController): void {
  const source = sourceOf(signal);
  if (!source) return;
  if (source.aborted) return call.abort(source.reason);
  let calls = running.get(source);
  if (!calls) {
    calls = new Set();
    running.set(source, calls);
    if (relaySignals.has(source)) source.addEventListener("abort", stopCalls, { once: true });
  }
  calls.add(call);
}

function unfollow(signal: AbortSignal | undefined, call: AbortController): void {
  const source = sourceOf(signal);
  const children = running.get(call.signal);
  running.delete(call.signal);
  if (!call.signal.aborted) inherited.set(call.signal, source ?? null);
  if (!source) return;
  const calls = running.get(source);
  if (!calls?.delete(call)) return;
  if (children) for (const child of children) calls.add(child);
  if (!calls.size) {
    running.delete(source);
    if (relaySignals.has(source)) source.removeEventListener("abort", stopCalls);
  }
}

function stopCalls(this: AbortSignal): void {
  // Collect before aborting so deep nesting never recurses through abort listeners.
  const stopped: AbortController[] = [];
  const signals: AbortSignal[] = [this];
  for (const signal of signals) {
    for (const call of running.get(signal) ?? []) {
      // Earlier abort listeners can start nested calls through this still-live context.
      inherited.set(call.signal, this);
      stopped.push(call);
      signals.push(call.signal);
    }
    running.delete(signal);
  }
  for (const call of stopped) {
    inherited.delete(call.signal);
    call.abort(this.reason);
  }
}

class TimedOut {}

/** Any thenable, since a host may return a query builder that runs when awaited. */
function isPending<T>(answer: T | Promise<T>): answer is Promise<T> {
  // SAFETY: optional chaining handles nullish answers and we check the unknown property before treating it as callable.
  return typeof (answer as { then?: unknown } | undefined)?.then === "function";
}

/** Passes a hook's verdict on, at once when it has one. No hook, or one that returns nothing, allows. */
function answered(
  verdict: Verdict | undefined | Promise<Verdict | undefined>,
  next: (verdict: Verdict) => Verdict | Promise<Verdict>,
): Verdict | Promise<Verdict> {
  if (!isPending(verdict)) return next(verdict ?? true);
  return Promise.resolve(verdict).then((late) => next(late ?? true));
}

/**
 * What `allow` answers, or a throw once `ms` pass or `signal` aborts: a hung `allow` cannot be
 * stopped, only left behind. The race handles its late rejection.
 */
async function permission<T>(
  asked: T | Promise<T>,
  subject: string,
  ms: number | undefined,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!isPending(asked)) return asked;
  const stop = new AbortController();
  const source = signal && relay(signal);
  let answer = asked;
  if (source) {
    const stopped = new Promise<never>((_, reject) => {
      stop.signal.addEventListener("abort", () => reject(stop.signal.reason));
    });
    answer = Promise.race([asked, stopped]);
    follow(source, stop);
  }
  try {
    return await withTimeout(answer, ms, stop);
  } catch (error) {
    if (!(error instanceof TimedOut)) throw error;
    throw new ReadTimeout({
      code: "WHOCALLS_TIMEOUT",
      why: `The permission check for ${subject} did not answer within its ${ms} ms limit, so nothing ran.`,
      fix: "Call again. If it keeps happening, the host's permission lookup is not answering.",
    });
  } finally {
    unfollow(source, stop);
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number | undefined,
  controller: AbortController,
): Promise<T> {
  if (ms === undefined) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject before aborting, so a handler that throws on abort does not win the race.
      reject(new TimedOut());
      controller.abort(new DOMException(`Timed out after ${ms} ms`, "TimeoutError"));
      stopCalls.call(controller.signal);
    }, ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

export async function hashInput(operation: string, input: unknown): Promise<string> {
  const text = `${operation}\n${JSON.stringify(input, sortKeys)}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function sortKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function closest(name: string, names: string[]): string[] {
  const longest = names.reduce((length, candidate) => Math.max(length, candidate.length), 0);
  // A caller picks the name's length; one over 32 characters longer than every candidate is no typo, so its tail can go.
  const compared = name.slice(0, longest + 32);
  return names
    .map((candidate) => ({ candidate, distance: distance(compared, candidate) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

// A segment is kebab case, so it is also a CLI command word: `app-env.set` is `mytool app-env set`.
const SEGMENT = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const NAME = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})+$`);
const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
// Shown in the error as code to paste, so its template literal stays unevaluated.
const REPORT_EXAMPLE = "report: (output, input) => `Set ${input.flag} to ${output.state}.`";
const STRENGTH: Record<Kind, number> = { read: 0, write: 1, destructive: 2 };
const CATALOG_TOOL_NAMES = new Set<string>(Object.values(CATALOG_TOOLS));
const BUILT_IN_CALLERS = new Set<Caller>(["cli", "mcp", "http", "ui"]);

function assertDefinitions(
  operations: readonly Operation<never>[],
  options: RegistryOptions<never>,
): void {
  const served = new Set(options.callers);
  const names = new Map<string, Operation<never>>();
  const tools = new Map<string, string>();
  const commands = new Map<string, string>();
  /** Group words to the operation `cli.default` runs for them. */
  const defaults = new Map<string, string>();

  for (const op of operations) {
    const fail = (message: string): never => {
      throw new OperationDefinitionError(op.name, message);
    };
    if (!NAME.test(op.name)) {
      fail(
        'a name is two or more lowercase segments joined by dots, each starting with a letter, with single hyphens inside a segment: "flags.set", "app-env.set", "queue.jobs-retry".',
      );
    }
    if (names.has(op.name)) fail("two operations have this name.");
    names.set(op.name, op);
    if (!op.description.trim()) {
      fail("description is empty: say when to use it, its side effects and when it declines.");
    }
    if (op.kind !== "read" && !op.report) {
      fail(
        `a ${op.kind} operation needs a report, the sentence people and models read after it runs. Add one, such as ${REPORT_EXAMPLE}.`,
      );
    }
    if (!isStandardSchema(op.input)) {
      fail(
        "the input schema needs `~standard.validate` and `~standard.jsonSchema`: a Standard Schema that also implements Standard JSON Schema.",
      );
    }
    if (op.output && !isJsonSchemaOutput(op.output)) {
      fail("the output schema needs `~standard.jsonSchema.output`: a Standard JSON Schema.");
    }
    if (op.http) {
      const { maxBytes, status } = op.http;
      if (op.exclude?.http !== undefined) {
        fail("it has both an `http` entry and `exclude.http`; keep one.");
      }
      if (maxBytes !== undefined && !(Number.isInteger(maxBytes) && maxBytes > 0)) {
        fail(`http.maxBytes ${maxBytes} is not a positive whole number of bytes.`);
      }
      // A status outside 2xx would tell an HTTP client that a successful call failed.
      if (status !== undefined && !(Number.isInteger(status) && status >= 200 && status <= 299)) {
        fail(`http.status ${status} is not a success status, 200 to 299.`);
      }
      if (status === 204 || status === 205) {
        fail(`http.status ${status} cannot carry the JSON result. Use 200 instead.`);
      }
    }
    for (const [caller, reason] of Object.entries(op.exclude ?? {})) {
      // A built-in caller is fine unserved: one operation list feeds registries with different callers.
      if (!served.has(caller) && !BUILT_IN_CALLERS.has(caller))
        fail(`exclude names "${caller}", a caller the registry does not serve.`);
      if (!reason?.trim())
        fail(`exclude.${caller} needs a reason: why, and where to do it instead.`);
    }
    if (op.additive && op.kind !== "write") {
      fail(`additive applies to a write; a ${op.kind} operation cannot set it.`);
    }
    if (op.approval && !options.approval) {
      fail("approval needs the registry's `approval.check` to confirm grants.");
    }
    if (served.has("mcp")) {
      const excluded = op.exclude?.mcp !== undefined;
      if (!op.mcp && !excluded) {
        fail(
          "the registry serves MCP, so set `mcp: { tool, title }`, `{ via }`, `{ catalog: true }` or `exclude.mcp`.",
        );
      }
      if (op.mcp && excluded) fail("it has both an `mcp` entry and `exclude.mcp`; keep one.");
      if (op.mcp && "tool" in op.mcp) {
        const tool = op.mcp.tool;
        if (!SNAKE_CASE.test(tool))
          fail(`mcp.tool "${tool}" is not snake case, such as "set_flag".`);
        if (CATALOG_TOOL_NAMES.has(tool)) fail(`mcp.tool "${tool}" is a catalog tool name.`);
        const owner = tools.get(tool);
        if (owner) fail(`mcp.tool "${tool}" is already the tool of ${owner}.`);
        tools.set(tool, op.name);
      }
    }
    if (served.has("cli") && op.exclude?.cli === undefined) {
      const command = commandOf(op).join(" ");
      const owner = commands.get(command);
      if (owner) fail(`the CLI command "${command}" is already the command of ${owner}.`);
      commands.set(command, op.name);
      if (op.cli?.default) {
        const words = commandOf(op);
        if (words.length < 2) {
          fail(`cli.default needs a command of two or more words; "${command}" has no group.`);
        }
        const group = words.slice(0, -1).join(" ");
        const other = defaults.get(group);
        if (other) fail(`cli.default: ${other} is already the default of "${group}".`);
        defaults.set(group, op.name);
      }
    }
  }
  for (const [group, op] of defaults) {
    const owner = commands.get(group);
    if (owner) {
      throw new OperationDefinitionError(
        op,
        `cli.default makes "${group}" run it, and "${group}" is already the command of ${owner}.`,
      );
    }
  }

  if (!served.has("mcp")) return;
  for (const op of operations) {
    if (!op.mcp || !("via" in op.mcp)) continue;
    const via = op.mcp.via;
    const target = names.get(via);
    const fail = (message: string) => {
      throw new OperationDefinitionError(op.name, message);
    };
    if (!target) fail(`mcp.via names "${via}", which is not an operation of this registry.`);
    else if (!target.mcp || !("tool" in target.mcp)) {
      fail(`mcp.via names ${via}, which is not an MCP tool.`);
    } else if (STRENGTH[target.kind] < STRENGTH[op.kind]) {
      fail(
        `mcp.via names ${via}, a ${target.kind} operation, which cannot cover a ${op.kind} one.`,
      );
    }
  }
}

function isJsonSchemaOutput(schema: {
  "~standard": { jsonSchema?: { output?: unknown } };
}): boolean {
  return typeof schema["~standard"].jsonSchema?.output === "function";
}

function isStandardSchema(schema: unknown): boolean {
  const standard = (
    schema as { "~standard"?: { validate?: unknown; jsonSchema?: { input?: unknown } } } | undefined
  )?.["~standard"];
  return (
    typeof standard?.validate === "function" && typeof standard.jsonSchema?.input === "function"
  );
}
