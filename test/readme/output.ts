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
