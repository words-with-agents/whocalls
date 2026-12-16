import { checkBoundary, type BoundaryAdapter } from "whocalls/check";
import { createHttpHandler } from "whocalls/http";
import type { Result } from "whocalls";
import { createApp, registry, type App } from "./registry.ts";

// An adapter takes a call the way its interface would. `ctx` lacks `caller`: the adapter sets it.
const http: BoundaryAdapter<App> = {
  name: "http",
  // `probing` is the copy checkBoundary made, with its write handlers swapped for a probe.
  async call(probing, name, input, ctx) {
    const handler = createHttpHandler(probing, { context: () => ctx });
    const response = await handler.fetch(
      new Request(`https://flags.example/operations/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
    return (await response.json()) as Result;
  },
};

export const { problems } = await checkBoundary(registry, [http], {
  // A context that `allow` refuses for every write: nobody is signed in.
  denied: { app: createApp() },
  // A valid input per write, so each call gets past validation to `allow`.
  operations: { "flags.set": { environment: "staging", flag: "checkout", state: "off" } },
});
