import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { createRegistry, defineOperation, OperationError, unchanged } from "../../src/index.ts";
import type { App, Flag } from "./app.ts";

const operation = defineOperation<App>();

const environment = v.pipe(
  v.picklist(["staging", "production"]),
  v.description("The environment the flag lives in."),
);

export const findFlags = operation({
  name: "flags.find",
  kind: "read",
  description:
    "Finds flags by name and environment. Use it before setting a flag to see its current state.",
  input: toStandardJsonSchema(
    v.object({
      query: v.optional(
        v.pipe(
          v.string(),
          v.description("Part of the flag name. Leave it out to list every flag."),
        ),
        "",
      ),
      environment: v.optional(environment),
    }),
  ),
  run: (input, ctx): { flags: Flag[] } => ({
    flags: ctx.app.store.flags.filter(
      (flag) =>
        flag.flag.includes(input.query) &&
        (input.environment === undefined || flag.environment === input.environment),
    ),
  }),
  mcp: { tool: "find_flags", title: "Find flags" },
});

export const postNotice = operation({
  name: "notices.post",
  kind: "write",
  description: "Posts a notice to the team channel. Setting a flag posts one on its own.",
  input: toStandardJsonSchema(
    v.object({ text: v.pipe(v.string(), v.minLength(1), v.description("The notice text.")) }),
  ),
  run: (input, ctx) => {
    ctx.app.store.notices.push(input.text);
    return { posted: input.text };
  },
  report: (output) => `Posted "${output.posted}".`,
  mcp: { via: "flags.set" },
});

export const setFlag = operation({
  name: "flags.set",
  kind: "write",
  description:
    "Turns a flag on or off in one environment and posts a notice. Production needs a person's approval.",
  input: toStandardJsonSchema(
    v.object({
      environment,
      flag: v.pipe(v.string(), v.minLength(1), v.description("The flag name, such as checkout.")),
      state: v.pipe(v.picklist(["on", "off"]), v.description("The state to set.")),
    }),
  ),
  approval: (input) => input.environment === "production",
  idempotent: true,
  run: async (input, ctx): Promise<Flag> => {
    const flag = ctx.app.store.flags.find(
      (candidate) => candidate.environment === input.environment && candidate.flag === input.flag,
    );
    if (!flag) {
      throw new OperationError({
        code: "FLAG_NOT_FOUND",
        why: `There is no flag "${input.flag}" in ${input.environment}.`,
        fix: "Find the flag's name with flags.find.",
        changed: "no",
      });
    }
    if (flag.state === input.state)
      return unchanged(flag, `${flag.flag} was already ${flag.state}.`);
    flag.state = input.state;
    await ctx.call(postNotice, {
      text: `${flag.flag} is ${flag.state} in ${flag.environment}.`,
    });
    return flag;
  },
  report: (flag) => `${flag.flag} is now ${flag.state} in ${flag.environment}.`,
  mcp: { tool: "set_flag", title: "Set a flag" },
});

export const exportFlags = operation({
  name: "flags.export",
  kind: "read",
  description: "Exports every flag of an environment as CSV, for audits and spreadsheets.",
  input: toStandardJsonSchema(v.object({ environment })),
  run: (input, ctx): { csv: string } => ({
    csv: ctx.app.store.flags
      .filter((flag) => flag.environment === input.environment)
      .map((flag) => `${flag.flag},${flag.state}`)
      .join("\n"),
  }),
  mcp: { catalog: true },
});

export const clearCache = operation({
  name: "cache.clear",
  kind: "destructive",
  description:
    "Clears the flag cache, so every service reads flags from the store again. With dryRun it only counts the entries.",
  input: toStandardJsonSchema(
    v.object({
      dryRun: v.optional(
        v.pipe(v.boolean(), v.description("Count the cached entries without clearing them.")),
        false,
      ),
    }),
  ),
  readOnlyWhen: (input) => input.dryRun,
  run: (input, ctx) => {
    if (!input.dryRun) ctx.app.store.cacheClears += 1;
    return { clears: ctx.app.store.cacheClears };
  },
  report: (_output, input) =>
    input.dryRun ? "The cache would be cleared." : "Cleared the flag cache.",
  exclude: {
    mcp: "Clearing the cache slows every service for a minute; an operator runs `flags cache clear` from the CLI.",
  },
});

export const rotateKeys = operation({
  name: "keys.rotate",
  kind: "destructive",
  description:
    "Rotates the signing key that services use to read flags. Every service must reload.",
  input: toStandardJsonSchema(v.object({})),
  approval: "person",
  allow: (ctx) => (ctx.actor?.kind === "agent" ? { needs: "a person, not an agent" } : true),
  run: (_input, ctx) => {
    ctx.app.store.keyVersion += 1;
    return { version: ctx.app.store.keyVersion };
  },
  report: (output) => `Rotated the signing key to version ${output.version}.`,
  exclude: {
    mcp: "A key rotation needs a person at a terminal: run `flags keys rotate`.",
    ui: "A key rotation needs a person at a terminal: run `flags keys rotate`.",
  },
});

export const operations = [
  findFlags,
  setFlag,
  postNotice,
  exportFlags,
  clearCache,
  rotateKeys,
] as const;

export function grantKey(operation: string, inputHash: string, actor: string | undefined): string {
  return `${operation}:${inputHash}:${actor ?? "person"}`;
}

export const registry = createRegistry(operations, {
  name: "flags",
  callers: ["cli", "mcp", "http", "ui"],
  allow: (ctx, op) =>
    op.kind === "read" || ctx.app.role === "operator" ? true : { needs: "the operator role" },
  approval: {
    check: ({ operation, inputHash, ctx }) =>
      ctx.app.grants.delete(grantKey(operation, inputHash, ctx.actor?.id)),
    url: ({ operation, inputHash }) =>
      `https://flags.example/approve?operation=${operation}&input=${inputHash}`,
  },
});
