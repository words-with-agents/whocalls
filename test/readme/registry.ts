import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { createRegistry, defineOperation, OperationError, unchanged } from "whocalls";
import * as v from "valibot";

// What your handlers need: a database, a client, the current user's permissions.
export interface App {
  flags: Map<string, "on" | "off">;
  /** Approvals a person granted. A call consumes its grant. */
  grants: Set<string>;
}

const operation = defineOperation<App>();

const environment = v.pipe(
  v.picklist(["staging", "production"]),
  v.description("The environment the flag lives in."),
);

export const findFlags = operation({
  name: "flags.find",
  kind: "read",
  description: "Finds flags by name. Use it before setting a flag to see its state.",
  input: toStandardJsonSchema(
    v.object({
      query: v.optional(v.pipe(v.string(), v.description("Part of the flag name.")), ""),
    }),
  ),
  run: (input, ctx) => ({
    flags: [...ctx.app.flags]
      .filter(([key]) => key.includes(input.query))
      .map(([key, state]) => ({ key, state })),
  }),
  mcp: { tool: "find_flags", title: "Find flags" },
});

export const setFlag = operation({
  name: "flags.set",
  kind: "write",
  description: "Turns a flag on or off in one environment. Production needs a person's approval.",
  input: toStandardJsonSchema(
    v.object({
      environment,
      flag: v.pipe(v.string(), v.minLength(1), v.description("The flag name, such as checkout.")),
      state: v.pipe(v.picklist(["on", "off"]), v.description("The state to set.")),
    }),
  ),
  approval: (input) => input.environment === "production",
  run: (input, ctx) => {
    const key = `${input.environment}/${input.flag}`;
    const current = ctx.app.flags.get(key);
    if (current === undefined) {
      throw new OperationError({
        code: "FLAG_NOT_FOUND",
        why: `There is no flag "${input.flag}" in ${input.environment}.`,
        fix: "Find the flag's name with flags.find.",
        status: 404,
        changed: "no",
      });
    }
    if (current === input.state) return unchanged(input, `${input.flag} was already ${current}.`);
    ctx.app.flags.set(key, input.state);
    return input;
  },
  report: (output) => `${output.flag} is now ${output.state} in ${output.environment}.`,
  mcp: { tool: "set_flag", title: "Set a flag" },
});

export const clearCache = operation({
  name: "cache.clear",
  kind: "destructive",
  description: "Clears the flag cache, so every service reads flags again.",
  input: toStandardJsonSchema(v.object({})),
  run: () => ({ cleared: true }),
  report: () => "Cleared the flag cache.",
  exclude: {
    mcp: "Clearing the cache slows every service for a minute. An operator runs `acme cache clear`.",
    ui: "Only operators clear the cache, from the CLI.",
  },
});

export const registry = createRegistry([findFlags, setFlag, clearCache], {
  name: "acme",
  version: "1.0.0",
  callers: ["cli", "mcp", "http", "ui"],
  // Runs before every operation's own `allow`, on every interface.
  allow: (ctx, op) => (op.kind === "read" || ctx.user ? true : { needs: "a signed-in user" }),
  approval: {
    // True when a person approved this exact request. You store and consume the grants.
    check: ({ operation, inputHash, ctx }) =>
      ctx.app.grants.delete(`${operation}:${inputHash}:${ctx.actor?.id ?? "person"}`),
    url: ({ operation }) => `https://flags.example/approve?operation=${operation}`,
  },
});

export function createApp(): App {
  return {
    flags: new Map([
      ["staging/checkout", "on"],
      ["production/checkout", "on"],
      ["production/dark-mode", "off"],
    ]),
    grants: new Set(),
  };
}
