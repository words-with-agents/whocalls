import { createHttpHandler } from "whocalls/http";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const handler = createHttpHandler(registry, {
  // Authenticate before `fetch`, and load the person's permissions here.
  context: (request) => ({
    app,
    ...(request.headers.has("authorization") ? { user: { id: "maxi" } } : {}),
  }),
});

// Mounted at /operations: POST /operations/flags.find, GET /operations for the manifest.
export default { fetch: (request: Request) => handler.fetch(request) };
