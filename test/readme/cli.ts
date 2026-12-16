import { createCli } from "whocalls/cli";
import { createApp, registry } from "./registry.ts";

const app = createApp();

export const cli = createCli(registry, {
  context: () => ({ app, user: { id: "maxi" } }),
});
