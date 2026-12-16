// Names with kebab-case segments, through every adapter: the name is the route, its segments the
// CLI command words, and the client reaches a hyphenated segment with brackets.
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { createCli } from "../src/cli.ts";
import { createClient } from "../src/client.ts";
import { createHttpHandler } from "../src/http.ts";
import { createRegistry, defineOperation, type ResultOf } from "../src/index.ts";
import { scanClientCalls } from "../src/vite.ts";

const operation = defineOperation<{ env: Map<string, string> }>();

const setVariable = operation({
  name: "app-env.set",
  kind: "write",
  description: "Sets an environment variable of the app.",
  input: toStandardJsonSchema(
    v.object({
      key: v.pipe(v.string(), v.description("The variable name.")),
      value: v.pipe(v.string(), v.description("The value.")),
      dryRun: v.optional(v.pipe(v.boolean(), v.description("Only validate.")), false),
    }),
  ),
  run: (input, ctx) => {
    ctx.app.env.set(input.key, input.value);
    return { key: input.key };
  },
  report: (output) => `Set ${output.key}.`,
  mcp: { tool: "set_app_env", title: "Set an app variable" },
});

const retryJobs = operation({
  name: "queue.jobs-retry",
  kind: "write",
  description: "Retries the failed jobs of the queue.",
  input: toStandardJsonSchema(v.object({})),
  run: () => ({ retried: 2 }),
  report: (output) => `Retried ${output.retried} jobs.`,
  mcp: { tool: "retry_jobs", title: "Retry jobs" },
});

const registry = createRegistry([setVariable, retryJobs], {
  name: "acme",
  version: "1.0.0",
  callers: ["cli", "mcp", "http", "ui"],
});
const app = { env: new Map<string, string>() };
const handler = createHttpHandler(registry, { context: () => ({ app }) });
const seen: string[] = [];
const client = createClient<typeof registry>({
  baseUrl: "https://acme.example/operations",
  fetch: (input, init) => {
    const request = new Request(input, init);
    seen.push(new URL(request.url).pathname);
    return handler.fetch(request);
  },
});

describe("kebab-case names", () => {
  it("keep the hyphen in CLI command words and flag names come from the input unchanged", async () => {
    let stdout = "";
    const cli = createCli(registry, {
      context: () => ({ app }),
      io: {
        env: {},
        stdin: Object.assign(new PassThrough(), { isTTY: false }).end(),
        stdout: { write: (chunk: string) => void (stdout += chunk), isTTY: false },
        stderr: { write: () => {}, isTTY: false },
      },
    });
    expect(cli.surface().map((entry) => entry.id)).toEqual(["app-env set", "queue jobs-retry"]);
    expect(await cli.run(["app-env", "set", "--key", "TOKEN", "--value", "x", "--dry-run"])).toBe(
      0,
    );
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, operation: "app-env.set" });
    expect(app.env.get("TOKEN")).toBe("x");
  });

  it("are the HTTP route as they are, and the client reaches them with brackets", async () => {
    const result = await client["app-env"].set({ key: "REGION", value: "eu" });
    expect(result).toMatchObject({ ok: true, message: "Set REGION." });
    expect(await client.queue["jobs-retry"]({})).toMatchObject({ ok: true });
    expect(seen).toEqual(["/operations/app-env.set", "/operations/queue.jobs-retry"]);
    expectTypeOf(result).toEqualTypeOf<ResultOf<{ key: string }, "write">>();
    const never = () => {
      // @ts-expect-error there is no camelCase alias: one name, one spelling
      void client.appEnv.set({ key: "a", value: "b" });
    };
    expect(never).toBeTypeOf("function");
  });

  it("are what the scan reads from bracket segments and call(name)", () => {
    expect(
      scanClientCalls({ root: join(import.meta.dirname, "fixtures/ui"), include: ["kebab"] }),
    ).toEqual({ "kebab/AppEnv.js": ["app-env.set", "app-env.unset", "queue.jobs-retry"] });
  });
});
