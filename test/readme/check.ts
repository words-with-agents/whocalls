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
