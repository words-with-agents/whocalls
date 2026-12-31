// What each interface serves, in the shapes the adapters produce and the check reads.
import type { Caller, Kind, Operation } from "./operation.ts";

/** Tools the MCP server adds when a listed operation is `catalog: true`. */
export const CATALOG_TOOLS = {
  search: "search_operations",
  describe: "describe_operation",
  runRead: "run_read_operation",
  runWrite: "run_write_operation",
} as const;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** The hints a tool for `op` serves: what the MCP server sends and what the check expects. */
export function toolHints(
  op: Pick<Operation, "kind" | "idempotent" | "additive" | "openWorld">,
): Omit<McpToolAnnotations, "title"> {
  // Left out when unset, which MCP reads as true: a tool may reach outside.
  const world = op.openWorld === undefined ? {} : { openWorldHint: op.openWorld };
  // The specification gives destructive and idempotent hints meaning only when readOnlyHint is false.
  if (op.kind === "read") return { readOnlyHint: true, ...world };
  return {
    readOnlyHint: false,
    // MCP calls an update destructive unless it only adds, so a write that sets a value is one.
    destructiveHint: !(op.kind === "write" && op.additive === true),
    idempotentHint: op.idempotent ?? false,
    ...world,
  };
}

/** A tool as `tools/list` returns it. */
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
    [key: string]: unknown;
  };
  outputSchema?: { type: "object"; [key: string]: unknown };
  annotations?: McpToolAnnotations;
  _meta?: Record<string, unknown>;
}

/**
 * The `outputSchema` of a tool whose operation declares an output. The tool's `structuredContent`
 * is the whole `Result`, so the schema describes it, with the operation's output inside, or a strict
 * client rejects every call.
 */
export function mcpOutputSchema(
  output: Record<string, unknown>,
): NonNullable<McpTool["outputSchema"]> {
  // A nested `$schema` is invalid, and `$defs` keep resolving from the root where `#/$defs/x` points.
  const { $schema: _dialect, $defs, ...schema } = output;
  const common = {
    operation: { type: "string" },
    durationMs: { type: "number" },
  };
  return {
    type: "object",
    oneOf: [
      {
        type: "object",
        properties: {
          ok: { const: true },
          ...common,
          changed: { enum: ["yes", "no"] },
          output: schema,
          message: { type: "string" },
        },
        required: ["ok", "operation", "changed", "output", "durationMs"],
      },
      {
        type: "object",
        properties: {
          ok: { const: false },
          ...common,
          changed: { enum: ["no", "unknown"] },
          failure: {
            type: "object",
            properties: {
              code: { type: "string" },
              why: { type: "string" },
              details: { type: "object" },
            },
            required: ["code", "why"],
          },
        },
        required: ["ok", "operation", "changed", "failure", "durationMs"],
      },
    ],
    ...($defs === undefined ? {} : { $defs }),
  };
}

/** A CLI command and the operation it runs, as `cliSurface` reads them. */
export interface CliCommand {
  command: string[];
  operation: string;
}

/** What `GET <base>` returns: the operations this caller may use, and those it is refused with what it needs. */
export interface HttpManifest {
  name: string;
  version: string;
  operations: HttpManifestOperation[];
  denied: (HttpManifestOperation & { needs: string })[];
}

/** What `GET <base>?view=access` returns: the manifest's access decisions without the definitions, for a caller that has them. `&operation=<name>` narrows it to one operation. */
export interface HttpAccess {
  operations: { name: string }[];
  denied: { name: string; needs: string }[];
}

/** An operation as its definition declares it, without the functions, so another process can serve it. */
export interface HttpManifestOperation {
  name: string;
  kind: Kind;
  summary: string;
  description: string;
  /** Standard JSON Schema of the input, target `draft-2020-12`. */
  inputSchema: Record<string, unknown>;
  /** Standard JSON Schema of `output`, target `draft-2020-12`, when the operation declares one. */
  outputSchema?: Record<string, unknown>;
  idempotent?: boolean;
  additive?: true;
  openWorld?: boolean;
  longRunning?: true;
  /** It may need a person's approval: `approval` is set, as `"person"` or a predicate on the input. */
  approval?: true;
  http?: { maxBytes: number };
  mcp?: { tool: string; title: string } | { via: string } | { catalog: true };
  cli?: { command?: string[]; positional?: string[]; default?: true };
  exclude?: Partial<Record<Caller, string>>;
}

/** What `scanClientCalls` returns: per file, the operations it calls through the typed client. Files with no call are left out. */
export type ClientScan = Record<string, string[]>;
