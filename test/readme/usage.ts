import { createRegistry } from "whocalls";
import { clearCache, createApp, findFlags } from "./registry.ts";

export const usage = new Map<string, number>();

// `onCall` runs after every call, nested ones too, with the interface that made it.
const counted = createRegistry([findFlags, clearCache], {
  name: "acme",
  version: "1.0.0",
  callers: ["cli", "mcp", "http", "ui"],
  onCall: ({ caller, result }) => {
    const key = `${caller} ${result.operation}`;
    usage.set(key, (usage.get(key) ?? 0) + 1);
  },
});

const app = createApp();
await counted.call("flags.find", {}, { caller: "ui", app });
await counted.call("flags.find", {}, { caller: "mcp", app });
await counted.call("flags.find", {}, { caller: "ui", app });
