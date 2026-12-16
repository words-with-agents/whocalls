import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { expectTypeOf, it } from "vite-plus/test";
import { createClient } from "../src/client.ts";
import { createRegistry, defineOperation } from "../src/index.ts";
import { toolOf, type McpTool } from "../src/mcp.ts";

const operation = defineOperation();
const input = toStandardJsonSchema(v.object({}));
const common = { description: "Does it.", input, run: () => ({ id: "a" }) };
const report = (output: { id: string }) => output.id;

const read = operation({
  ...common,
  name: "a.read",
  kind: "read",
  mcp: { tool: "read", title: "Read" },
});
const write = operation({
  ...common,
  name: "a.write",
  kind: "write",
  report,
  mcp: { tool: "write", title: "Write", format: (output) => output.id },
});
const erase = operation({
  ...common,
  name: "a.erase",
  kind: "destructive",
  report,
  mcp: { catalog: true },
});
const step = operation({ ...common, name: "a.step", kind: "read", mcp: { via: "a.read" } });
const none = operation({ ...common, name: "a.none", kind: "read" });
const registry = createRegistry([read, write, erase, step, none], {
  name: "a",
  version: "1",
  callers: [],
});
const ctx = { caller: "http", app: undefined } as const;

it("types a declared tool as defined", () => {
  expectTypeOf(toolOf(read)).toEqualTypeOf<McpTool>();
  expectTypeOf(toolOf(write)).toEqualTypeOf<McpTool>();
  expectTypeOf(toolOf(erase)).toEqualTypeOf<McpTool | undefined>();
  expectTypeOf(toolOf(step)).toEqualTypeOf<McpTool | undefined>();
  expectTypeOf(toolOf(none)).toEqualTypeOf<McpTool | undefined>();
});

it("types the message by kind", async () => {
  const written = await registry.call("a.write", {}, ctx);
  if (written.ok) expectTypeOf(written.message).toEqualTypeOf<string>();
  const erased = await registry.call("a.erase", {}, ctx);
  if (erased.ok) expectTypeOf(erased.message).toEqualTypeOf<string>();
  const found = await registry.call("a.read", {}, ctx);
  if (found.ok) expectTypeOf(found.message).toEqualTypeOf<string | undefined>();
  const client = createClient<typeof registry>({
    baseUrl: "http://x",
    fetch: async () => Response.json(written),
  });
  const posted = await client.a.write({});
  if (posted.ok) expectTypeOf(posted.message).toEqualTypeOf<string>();
});
