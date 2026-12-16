import { outputSchemaOf } from "./adapter.ts";
import {
  CATALOG_TOOLS,
  mcpOutputSchema,
  toolHints,
  type ClientScan,
  type CliCommand,
  type HttpManifest,
  type McpTool,
} from "./interfaces.ts";
import { formatMatrix } from "./matrix.ts";
import {
  OperationError,
  type CallContext,
  type Caller,
  type Operation,
  type Result,
} from "./operation.ts";
import { createRegistry, sortKeys, type Registry } from "./registry.ts";

export type {
  ClientScan,
  CliCommand,
  HttpManifest,
  HttpManifestOperation,
  McpTool,
  McpToolAnnotations,
} from "./interfaces.ts";

/** A tool, a command, a route or a UI action, and what it reaches, or the reason it lives on this interface alone. */
export type SurfaceEntry = ({ operations: string[] } | { only: string }) & {
  id: string;
  /** The MCP tool behind the entry, for the shape checks. */
  tool?: McpTool;
};

export type ProblemCode =
  | "MISSING"
  | "EXCLUDED_BUT_SERVED"
  | "UNKNOWN_ENTRY"
  | "UNKNOWN_OPERATION"
  | "NO_SURFACE"
  | "MULTI_OPERATION_ACTION"
  | "MCP_HINT_MISMATCH"
  | "MCP_UNDESCRIBED_PROPERTY"
  | "MCP_TOO_MANY_TOOLS"
  | "HANDLER_RAN"
  | "NOT_REACHED"
  // The codes of `mcpToolList` findings, such as is-mcp-ok's `MCP0001`.
  | (string & {});

export interface Problem {
  code: ProblemCode;
  severity: "error" | "warning";
  /** The interface, or the adapter's name for `checkBoundary`. */
  caller: Caller;
  operation?: string;
  entry?: string;
  why: string;
  fix: string;
}

/** A finding of a tool list check, such as is-mcp-ok's `checkMcpToolList`. */
export interface McpToolListFinding {
  code: string;
  severity: "error" | "warn" | "info";
  tool?: string;
  message: string;
  fix: string;
}

export interface CheckOptions {
  /** Runs on the MCP tools; its errors and warnings become problems, its info findings are dropped. */
  mcpToolList?(tools: McpTool[]): readonly McpToolListFinding[];
}

const MAX_TOOLS = 30;

const SURFACE_SOURCE: Record<string, string> = {
  mcp: "server.surface()",
  cli: "cli.surface()",
  http: "http.surface()",
  ui: "uiSurface(scan), with the scan from whocallsUi or scanClientCalls",
};

/** Compares the registry with what each interface serves, in both directions. */
export function checkInterfaces(
  registry: Registry,
  surfaces: Partial<Record<Caller, SurfaceEntry[]>>,
  options: CheckOptions = {},
): { problems: Problem[]; matrix: string } {
  const problems: Problem[] = [];
  for (const caller of registry.options.callers) {
    const entries = surfaces[caller];
    if (!entries) {
      problems.push({
        code: "NO_SURFACE",
        severity: "error",
        caller,
        why: `The registry serves ${caller}, and the check got nothing it serves.`,
        fix: `Pass surfaces.${caller}, from ${SURFACE_SOURCE[caller] ?? "the list that interface serves"}.`,
      });
      continue;
    }
    const reached = new Set<string>();
    for (const entry of entries) {
      if (entry.tool) problems.push(...toolShape(registry, entry.tool));
      if ("only" in entry) {
        if (!entry.only.trim()) problems.push(unknownEntry(caller, entry.id));
        continue;
      }
      if (entry.operations.length === 0) problems.push(unknownEntry(caller, entry.id));
      for (const name of entry.operations) {
        const op = registry.get(name);
        if (!op) {
          problems.push({
            code: "UNKNOWN_OPERATION",
            severity: "error",
            caller,
            operation: name,
            entry: entry.id,
            why: `${entry.id} reaches ${name}, which is not an operation of ${registry.options.name}.`,
            fix: `Rename it to an operation of the registry, or add ${name} to the registry.`,
          });
          continue;
        }
        reached.add(name);
        const reason = op.exclude?.[caller];
        if (reason !== undefined) {
          problems.push({
            code: "EXCLUDED_BUT_SERVED",
            severity: "error",
            caller,
            operation: name,
            entry: entry.id,
            why: `${entry.id} reaches ${name}, which the registry excludes for ${caller}: ${reason}`,
            fix: `Remove it from ${caller}, or drop exclude.${caller} from ${name}.`,
          });
        }
      }
      const writes = entry.operations.filter((name) => {
        const kind = registry.get(name)?.kind;
        return kind !== undefined && kind !== "read";
      });
      if (caller === "ui" && writes.length > 1) {
        problems.push({
          code: "MULTI_OPERATION_ACTION",
          severity: "warning",
          caller,
          entry: entry.id,
          why: `${entry.id} calls ${writes.join(", ")}, so one action may need several writes.`,
          fix: "Make it one operation that does the whole job, and call the others through ctx.call.",
        });
      }
    }
    for (const op of registry.operations) {
      if (op.exclude?.[caller] !== undefined || reached.has(op.name)) continue;
      problems.push({
        code: "MISSING",
        severity: "error",
        caller,
        operation: op.name,
        why: `${op.name} is neither served on ${caller} nor excluded from it.`,
        fix: `Serve it on ${caller}, or add exclude.${caller} with why, and where to do it instead.`,
      });
    }
    if (caller === "mcp") problems.push(...toolList(entries, options));
  }
  return { problems, matrix: formatMatrix(registry) };
}

function unknownEntry(caller: Caller, id: string): Problem {
  return {
    code: "UNKNOWN_ENTRY",
    severity: "error",
    caller,
    entry: id,
    why: `${caller} serves ${id}, which reaches no operation and has no reason to live on ${caller} alone.`,
    fix: `Make it an operation, or give the entry an \`only\` reason.`,
  };
}

function toolShape(registry: Registry, tool: McpTool): Problem[] {
  const op = registry.operations.find(
    (candidate) => candidate.mcp && "tool" in candidate.mcp && candidate.mcp.tool === tool.name,
  );
  if (!op) return [];
  const problems: Problem[] = [];
  const annotations = tool.annotations ?? {};
  // The MCP specification's defaults for hints a tool leaves out.
  const actual = {
    readOnlyHint: annotations.readOnlyHint ?? false,
    destructiveHint: annotations.destructiveHint ?? true,
    idempotentHint: annotations.idempotentHint ?? false,
    openWorldHint: annotations.openWorldHint ?? true,
  };
  const expected = toolHints(op);
  const wrong = (Object.keys(expected) as (keyof typeof actual)[]).filter(
    (hint) => actual[hint] !== expected[hint],
  );
  if (wrong.length > 0) {
    problems.push({
      code: "MCP_HINT_MISMATCH",
      severity: "error",
      caller: "mcp",
      operation: op.name,
      entry: tool.name,
      why: `${tool.name} says ${wrong.map((hint) => `${hint}: ${actual[hint]}`).join(", ")}, and ${op.name} is a ${op.kind}${op.idempotent ? ", idempotent" : ""} operation${op.openWorld === undefined ? "" : op.openWorld ? " that reaches outside the app" : " that stays inside the app"}.`,
      fix: `Serve ${wrong.map((hint) => `${hint}: ${expected[hint]}`).join(", ")}.`,
    });
  }
  const output = outputSchemaOf(op);
  if (output) {
    const wanted = JSON.stringify(mcpOutputSchema(output), sortKeys);
    if (JSON.stringify(tool.outputSchema, sortKeys) !== wanted) {
      problems.push({
        code: "MCP_OUTPUT_SCHEMA_MISMATCH",
        severity: "error",
        caller: "mcp",
        operation: op.name,
        entry: tool.name,
        why: `${tool.name} ${tool.outputSchema ? "serves an outputSchema that differs from" : "has no outputSchema, and"} the output of ${op.name}. The tool result's structured content is the whole Result, so a client validates it against that shape.`,
        fix: `Serve the outputSchema \`createMcpServer\` makes for ${op.name}, from \`toolOf\`.`,
      });
    }
  }
  const undescribed = Object.entries(tool.inputSchema.properties ?? {})
    .filter(([, schema]) => typeof schema.description !== "string" || !schema.description.trim())
    .map(([name]) => name);
  if (undescribed.length > 0) {
    problems.push({
      code: "MCP_UNDESCRIBED_PROPERTY",
      severity: "warning",
      caller: "mcp",
      operation: op.name,
      entry: tool.name,
      why: `${tool.name} has input properties without a description: ${undescribed.join(", ")}. A model guesses what they mean.`,
      fix: `Describe ${undescribed.join(", ")} in the input schema of ${op.name}.`,
    });
  }
  return problems;
}

function toolList(entries: SurfaceEntry[], options: CheckOptions): Problem[] {
  const tools = entries.flatMap((entry) => (entry.tool ? [entry.tool] : []));
  const problems: Problem[] = [];
  if (tools.length > MAX_TOOLS) {
    problems.push({
      code: "MCP_TOO_MANY_TOOLS",
      severity: "warning",
      caller: "mcp",
      why: `The MCP server lists ${tools.length} tools; past ${MAX_TOOLS}, clients drop tools and models pick the wrong one.`,
      fix: "Move operations a model rarely needs into the catalog with `mcp: { catalog: true }`, or behind a job with `mcp: { via }`.",
    });
  }
  for (const finding of options.mcpToolList?.(tools) ?? []) {
    if (finding.severity === "info") continue;
    problems.push({
      code: finding.code,
      severity: finding.severity === "error" ? "error" : "warning",
      caller: "mcp",
      ...(finding.tool === undefined ? {} : { entry: finding.tool }),
      why: finding.message,
      fix: finding.fix,
    });
  }
  return problems;
}

/** Entries from a `tools/list` result, for a hand-written server; `server.surface()` makes them for `createMcpServer`. A tool reaches its operation and every operation whose `via` names it. */
export function mcpSurface(registry: Registry, tools: McpTool[]): SurfaceEntry[] {
  const catalog = registry.operations.filter((op) => op.mcp && "catalog" in op.mcp);
  return tools.map((tool): SurfaceEntry => {
    switch (tool.name) {
      case CATALOG_TOOLS.search:
      case CATALOG_TOOLS.describe:
        return { id: tool.name, only: "Finds and describes the catalog operations.", tool };
      case CATALOG_TOOLS.runRead:
        return {
          id: tool.name,
          operations: names(catalog.filter((op) => op.kind === "read")),
          tool,
        };
      case CATALOG_TOOLS.runWrite: {
        const writes = names(catalog.filter((op) => op.kind !== "read"));
        return writes.length > 0
          ? { id: tool.name, operations: writes, tool }
          : { id: tool.name, only: "Runs catalog writes; the catalog has none.", tool };
      }
    }
    const op = registry.operations.find(
      (candidate) => candidate.mcp && "tool" in candidate.mcp && candidate.mcp.tool === tool.name,
    );
    if (!op) return { id: tool.name, operations: [], tool };
    const covered = registry.operations.filter(
      (candidate) => candidate.mcp && "via" in candidate.mcp && candidate.mcp.via === op.name,
    );
    return { id: tool.name, operations: [op.name, ...names(covered)], tool };
  });
}

/** Entries from a hand-written CLI's commands; `cli.surface()` makes them for a `createCli` CLI. */
export function cliSurface(commands: CliCommand[]): SurfaceEntry[] {
  return commands.map(({ command, operation }) => ({
    id: command.join(" "),
    operations: [operation],
  }));
}

/** Entries from the manifest at `GET <base>`. Only `operations` is read, so a hand-written interface needs no other field. */
export function httpSurface(manifest: Pick<HttpManifest, "operations">): SurfaceEntry[] {
  return manifest.operations.map(({ name }) => ({ id: name, operations: [name] }));
}

/** Entries from `scanClientCalls` or the `whocallsUi` output: one action per file. */
export function uiSurface(scan: ClientScan): SurfaceEntry[] {
  return Object.entries(scan).map(([file, calls]) => ({
    id: file,
    operations: [...new Set(calls)],
  }));
}

function names(operations: readonly Operation[]): string[] {
  return operations.map((op) => op.name);
}

/**
 * An adapter under test. `call` builds it on `registry`, the probing copy `checkBoundary` hands
 * it, and makes one call the way its interface would.
 */
export interface BoundaryAdapter<App = unknown> {
  name: string;
  call(
    registry: Registry<App>,
    operation: string,
    input: unknown,
    ctx: Omit<CallContext<App>, "caller">,
  ): Promise<Result>;
}

export interface BoundaryOptions<App = unknown> {
  /** A context that `allow` refuses for every write and destructive operation. */
  denied: Omit<CallContext<App>, "caller">;
  /** A valid input per operation name, so the call gets past validation to `allow`. Others get `{}`. */
  operations?: Record<string, unknown>;
}

/**
 * Calls each write and destructive operation through each adapter with the denied context and
 * no approval grant, and reports any call whose handler ran. The adapters get a copy of the
 * registry whose write handlers are probes, so nothing is written, and the registry itself, which
 * other calls may be using, is left as it is.
 */
export async function checkBoundary<App>(
  registry: Registry<App>,
  adapters: BoundaryAdapter<App>[],
  options: BoundaryOptions<App>,
): Promise<{ problems: Problem[] }> {
  const { confirmedByPerson: _confirmed, ...denied } = options.denied;
  const problems: Problem[] = [];
  const ran = new Set<string>();
  const probed = registry.operations.map((op): Operation<App> => {
    if (op.kind === "read") return op;
    return {
      ...op,
      run: () => {
        ran.add(op.name);
        throw new OperationError({
          code: "WHOCALLS_BOUNDARY_PROBE",
          why: "checkBoundary stopped the handler.",
          changed: "no",
        });
      },
    };
  });
  // No grant is ever found, and no probe reaches the host's audit through onCall.
  const { approval } = registry.options;
  const settings = {
    ...registry.options,
    ...(approval ? { approval: { ...approval, check: () => false } } : {}),
  };
  delete settings.onCall;
  // The probing copy keeps the typed `call`; adapters take the untyped registry.
  const probing = createRegistry(probed, settings);
  for (const op of probed) {
    if (op.kind === "read") continue;
    for (const adapter of adapters) {
      ran.clear();
      const result = await adapter
        .call(probing, op.name, options.operations?.[op.name] ?? {}, denied)
        .catch((error: unknown) => {
          // An adapter that runs handlers itself can let the probe's throw escape.
          if (ran.size > 0) return undefined;
          throw error;
        });
      if (ran.size > 0) {
        problems.push({
          code: "HANDLER_RAN",
          severity: "error",
          caller: adapter.name,
          operation: op.name,
          why: `${adapter.name} ran the handler of ${[...ran].join(", ")} for a context that allow refuses.`,
          fix: `Make ${adapter.name} call registry.call instead of running handlers; if it does, check that allow refuses the denied context.`,
        });
      } else if (result && !result.ok && result.failure.code === "WHOCALLS_INVALID_INPUT") {
        problems.push({
          code: "NOT_REACHED",
          severity: "warning",
          caller: adapter.name,
          operation: op.name,
          why: `${op.name} rejected the probe's input through ${adapter.name}, so allow was never reached.`,
          fix: `Pass a valid input for ${op.name} in options.operations.`,
        });
      }
    }
  }
  return { problems };
}
