import { createRegistry } from "whocalls";
import { createHttpHandler } from "whocalls/http";
import { createApp, findFlags, registry, setFlag } from "./registry.ts";

const strict = createRegistry([findFlags, setFlag], {
  ...registry.options,
  approval: {
    // `input` is validated, and a model wrote it: look for the approval in `ctx`, never in `input`.
    check: ({ operation, inputHash, ctx }) =>
      ctx.app.grants.delete(`${operation}:${inputHash}:${ctx.actor?.id ?? "person"}`) || {
        code: "CONFIRMATION_REQUIRED",
        why: `${operation} changes production, and nobody confirmed it.`,
        fix: "Ask the user to confirm the change in the console.",
        status: 409,
      },
  },
  unknown: (name) =>
    name.startsWith("experiments.")
      ? { why: "Experiments are off in this app.", fix: "Set `experiments: true` and redeploy." }
      : undefined,
});

const app = createApp();

export const handler = createHttpHandler(strict, {
  context: () => ({ app, user: { id: "maxi" } }),
  // Only the gateway knows the token, so a browser cannot pass for a model or the reverse.
  caller: (request) =>
    request.headers.get("x-gateway-token") === process.env.GATEWAY_TOKEN ? "mcp" : "ui",
});

const context = { caller: "mcp", app, user: { id: "maxi" } } as const;
export const refused = await strict.call(
  "flags.set",
  { environment: "production", flag: "checkout", state: "off" },
  context,
);
export const off = await strict.call("experiments.start" as string, {}, context);
