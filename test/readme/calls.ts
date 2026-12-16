import { createApp, registry } from "./registry.ts";

const app = createApp();
const person = { caller: "cli", app, user: { id: "maxi" } } as const;

export const found = await registry.call("flags.find", { query: "dark" }, person);

// A write that works, and one that changes nothing.
export const turnedOff = await registry.call(
  "flags.set",
  { environment: "staging", flag: "checkout", state: "off" },
  person,
);
export const alreadyOff = await registry.call(
  "flags.set",
  { environment: "staging", flag: "checkout", state: "off" },
  person,
);

// Production needs a person's approval, which the input cannot carry.
export const needsApproval = await registry.call(
  "flags.set",
  { environment: "production", flag: "checkout", state: "off" },
  person,
);

// A failure of the handler's own, and one before it ran.
export const missingFlag = await registry.call(
  "flags.set",
  { environment: "staging", flag: "nope", state: "on" },
  person,
);
// A model's input is not checked by the types, so a name typed as a string takes any input.
export const badInput = await registry.call("flags.set" as string, { environment: "dev" }, person);

// No signed-in user, so `allow` refuses the write.
export const notAllowed = await registry.call("cache.clear", {}, { caller: "http", app });

// Read-only mode: the same call, refused for what it is.
export const readOnly = await registry.call(
  "flags.set",
  { environment: "staging", flag: "checkout", state: "on" },
  { ...person, readOnly: true },
);
export const listed = (
  await registry.list({ caller: "mcp", app, user: { id: "maxi" }, readOnly: true })
).map((op) => op.name);
