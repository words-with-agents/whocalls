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
  // The body of `GET /operations`.
  http: httpSurface({
    name: "flags",
    operations: [
      route("flags.find", "read"),
      route("flags.set", "write"),
      route("cache.clear", "destructive"),
    ],
  }),
  // Per file, the operations it calls.
  ui: uiSurface({ "src/Flags.vue": ["flags.find", "flags.set"] }),
});
