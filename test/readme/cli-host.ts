import { createCli } from "whocalls/cli";
import { createApp, registry } from "./registry.ts";

const apps = { production: createApp(), staging: createApp() };

export const cli = createCli(registry, {
  flags: { staging: { type: "boolean", description: "Call the staging app." } },
  context: ({ staging }) => ({ app: staging ? apps.staging : apps.production }),
  approvalMessage: ({ operation, flags }) =>
    `Run ${operation.name} on ${flags.staging ? "staging" : "production"}?`,
  groups: { flags: "Find feature flags and turn them on or off." },
});
