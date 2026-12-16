import type { Caller, Operation } from "./operation.ts";
import { commandOf, type Registry } from "./registry.ts";

/** What `caller` sees of `op`: its tool or command, `via <name>`, `catalog` or `excluded`. */
function cell(op: Operation, caller: Caller): string {
  if (op.exclude?.[caller] !== undefined) return "excluded";
  if (caller === "cli") return commandOf(op).join(" ");
  if (caller !== "mcp") return op.name;
  if (!op.mcp) return "excluded";
  if ("tool" in op.mcp) return op.mcp.tool;
  if ("via" in op.mcp) return `via ${op.mcp.via}`;
  return "catalog";
}

/** The operation by caller table of a registry, as a Markdown table padded to line up in a terminal. */
export function formatMatrix(registry: Registry): string {
  const { callers } = registry.options;
  const rows = [
    ["operation", ...callers],
    ...registry.operations.map((op) => [op.name, ...callers.map((caller) => cell(op, caller))]),
  ];
  const widths = rows[0]!.map((_, column) =>
    Math.max(3, ...rows.map((row) => row[column]!.length)),
  );
  const line = (row: string[]) =>
    `| ${row.map((text, i) => text.padEnd(widths[i]!)).join(" | ")} |`;
  const [header, ...body] = rows;
  return [line(header!), line(widths.map((width) => "-".repeat(width))), ...body.map(line)].join(
    "\n",
  );
}
