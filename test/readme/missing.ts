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
