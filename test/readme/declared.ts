import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { createRegistry, defineOperation } from "whocalls";
import * as v from "valibot";

const operation = defineOperation();
const input = toStandardJsonSchema(v.object({}));

// A job someone asks a model for: it gets a tool, named here, not derived from `flags.find`.
const find = operation({
  name: "flags.find",
  kind: "read",
  description: "Finds flags by name.",
  input,
  run: () => [],
  mcp: { tool: "find_flags", title: "Find flags" },
});

// A step of that job, not a job: it rides on the tool of `flags.set` and gets no tool of its own.
const set = operation({
  name: "flags.set",
  kind: "write",
  description: "Turns a flag on or off and posts a notice.",
  input,
  run: () => ({}),
  report: () => "Set.",
  mcp: { tool: "set_flag", title: "Set a flag" },
});
const notice = operation({
  name: "notices.post",
  kind: "write",
  description: "Posts a notice to the team channel.",
  input,
  run: () => ({}),
  report: () => "Posted.",
  mcp: { via: "flags.set" },
});

// Rarely needed: found through the catalog tools instead of a tool of its own.
const exportFlags = operation({
  name: "flags.export",
  kind: "read",
  description: "Exports every flag as CSV.",
  input,
  run: () => "",
  mcp: { catalog: true },
});

// Left out on purpose, and the reason is the error a model reads when it asks.
const rotate = operation({
  name: "keys.rotate",
  kind: "destructive",
  description: "Rotates the signing key.",
  input,
  run: () => ({}),
  report: () => "Rotated.",
  exclude: { mcp: "A key rotation needs a person at a terminal: run `flags keys rotate`." },
});

export const registry = createRegistry([find, set, notice, exportFlags, rotate], {
  name: "flags",
  version: "1.0.0",
  callers: ["mcp"],
});
