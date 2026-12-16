import { createMcpServer } from "whocalls/mcp";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const server = createMcpServer(registry, {
  instructions: "Find flags before you set one.",
  // `request` is undefined over stdio. Read the person from your session when it is not.
  context: () => ({ app, user: { id: "maxi" }, actor: { id: "assistant", kind: "agent" } }),
});

// Over stdio: `await server.stdio()`. Over HTTP, on Node, a Worker or any fetch runtime:
export default { fetch: (request: Request) => server.fetch(request) };
