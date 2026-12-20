import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { checkInterfaces, mcpSurface, type McpTool } from "../src/check.ts";
import { createClient } from "../src/client.ts";
import { createHttpHandler } from "../src/http.ts";
import {
  createRegistry,
  defineOperation,
  OperationDefinitionError,
  type Operation,
  type ResultOf,
} from "../src/index.ts";
import type { HttpManifest } from "../src/interfaces.ts";
import { createMcpServer, toolOf } from "../src/mcp.ts";
import { createRemoteRegistry } from "../src/remote.ts";

const operation = defineOperation();

const queued = toStandardJsonSchema(v.object({ id: v.string(), position: v.number() }));

const enqueue = operation({
  name: "jobs.enqueue",
  kind: "write",
  description: "Queues a job and returns at once.",
  input: toStandardJsonSchema(v.object({ name: v.pipe(v.string(), v.description("The job.")) })),
  output: queued,
  http: { status: 202, maxBytes: 64 },
  // The return type is the output schema's type.
  run: (input) => ({ id: input.name, position: 1 }),
  report: (output) => `Queued ${output.id}.`,
  mcp: { tool: "enqueue_job", title: "Enqueue a job" },
});

const plain = operation({
  name: "jobs.list",
  kind: "read",
  description: "Lists the jobs.",
  input: toStandardJsonSchema(v.object({})),
  run: () => [] as string[],
  mcp: { tool: "list_jobs", title: "List jobs" },
});

const registry = createRegistry([enqueue, plain] as const, {
  name: "jobs",
  version: "1.0.0",
  callers: ["mcp", "http"],
});

const manifestOf = async (handler: ReturnType<typeof createHttpHandler>) =>
  (await (await handler.fetch(new Request("http://jobs.test/operations"))).json()) as HttpManifest;
const host = { context: () => ({ app: undefined }) };
const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  new Request(`http://jobs.test/operations/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
const ctx = { caller: "http", app: undefined } as const;

function definitionError(definition: Partial<Operation>) {
  try {
    createRegistry([{ ...enqueue, ...definition } as Operation], {
      name: "jobs",
      version: "1.0.0",
      callers: ["mcp", "http"],
    });
  } catch (error) {
    if (error instanceof OperationDefinitionError) return error.message;
    throw error;
  }
  throw new Error("expected a definition error");
}

describe("output", () => {
  it("types the handler and the call", async () => {
    const result = await registry.call("jobs.enqueue", { name: "a" }, ctx);
    expectTypeOf(result).toEqualTypeOf<ResultOf<{ id: string; position: number }, "write">>();
    // The schema is a contract for callers: a wrong shape at runtime is not checked.
    const wrong = operation({
      name: "jobs.wrong",
      kind: "read",
      description: "Returns what its schema does not describe.",
      input: toStandardJsonSchema(v.object({})),
      output: queued,
      run: () => ({ id: "a", position: "first" }) as never,
    });
    const loose = createRegistry([wrong] as const, { name: "j", version: "1", callers: [] });
    expect(await loose.call("jobs.wrong", {}, ctx)).toMatchObject({
      ok: true,
      output: { position: "first" },
    });
  });

  it("is served by MCP as the shape of structuredContent, the whole Result", () => {
    const tool = toolOf(enqueue);
    expect(tool?.outputSchema).toMatchObject({
      type: "object",
      oneOf: [
        {
          properties: {
            ok: { const: true },
            output: { type: "object", properties: { id: { type: "string" } } },
          },
          required: expect.arrayContaining(["ok", "output"]),
        },
        { properties: { ok: { const: false } }, required: expect.arrayContaining(["failure"]) },
      ],
    });
    expect(JSON.stringify(tool?.outputSchema)).not.toContain("$schema");
    expect(toolOf(plain)).not.toHaveProperty("outputSchema");
  });

  it("keeps the output's $defs at the root, where its refs point", () => {
    const withDefs = {
      ...enqueue,
      output: {
        "~standard": {
          ...queued["~standard"],
          jsonSchema: {
            ...queued["~standard"].jsonSchema,
            output: () => ({
              $schema: "https://json-schema.org/draft/2020-12/schema",
              $ref: "#/$defs/job",
              $defs: { job: { type: "object" } },
            }),
          },
        },
      },
    } as Operation;
    const schema = toolOf(withDefs)?.outputSchema;
    expect(schema?.$defs).toEqual({ job: { type: "object" } });
    expect(JSON.stringify(schema)).toContain('"$ref":"#/$defs/job"');
    expect(JSON.stringify(schema?.oneOf)).not.toContain('"$defs"');
  });

  it("is listed by tools/list and the catalog describe", async () => {
    const server = createMcpServer(registry, host);
    const response = await server.fetch(
      new Request("http://jobs.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const { result } = (await response.json()) as { result: { tools: McpTool[] } };
    expect(result.tools.find((tool) => tool.name === "enqueue_job")?.outputSchema).toEqual(
      toolOf(enqueue)?.outputSchema,
    );
    expect(result.tools.find((tool) => tool.name === "list_jobs")?.outputSchema).toBeUndefined();
  });

  it("is in the HTTP manifest, and the remote registry passes it on", async () => {
    const handler = createHttpHandler(registry, host);
    const manifest = await manifestOf(handler);
    const entry = manifest.operations.find((op) => op.name === "jobs.enqueue");
    expect(entry?.outputSchema).toMatchObject({ type: "object", properties: { id: {} } });
    expect(manifest.operations.find((op) => op.name === "jobs.list")).not.toHaveProperty(
      "outputSchema",
    );
    const remote = createRemoteRegistry({
      manifest,
      baseUrl: "http://jobs.test/operations",
      callers: ["mcp"],
    });
    expect(toolOf(remote.get("jobs.enqueue") as Operation)?.outputSchema).toEqual(
      toolOf(enqueue)?.outputSchema,
    );
  });

  it("must be a Standard JSON Schema", () => {
    expect(
      definitionError({
        output: { "~standard": { version: 1, vendor: "x", validate: () => ({}) } },
      } as never),
    ).toMatch(/output schema needs `~standard.jsonSchema.output`/);
  });

  it("is checked on a hand-written tool", () => {
    const served = toolOf(enqueue) as McpTool;
    const problems = (tool: McpTool) =>
      checkInterfaces(registry, {
        mcp: mcpSurface(registry, [tool, toolOf(plain) as McpTool]),
        http: [],
      }).problems.map((problem) => problem.code);
    expect(problems(served)).not.toContain("MCP_OUTPUT_SCHEMA_MISMATCH");
    expect(problems({ ...served, outputSchema: undefined })).toContain(
      "MCP_OUTPUT_SCHEMA_MISMATCH",
    );
    expect(problems({ ...served, outputSchema: { type: "object", properties: {} } })).toContain(
      "MCP_OUTPUT_SCHEMA_MISMATCH",
    );
  });
});

describe("http entry", () => {
  const handler = createHttpHandler(registry, { ...host, maxBytes: 1024 });

  it("answers a success with the operation's status", async () => {
    const response = await handler.fetch(post("jobs.enqueue", '{"name":"a"}'));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, output: { id: "a" } });
    expect((await handler.fetch(post("jobs.list", "{}"))).status).toBe(200);
    // A failure keeps its own status.
    expect((await handler.fetch(post("jobs.enqueue", "{}"))).status).toBe(400);
  });

  it("limits the route's body in place of the handler's, by length and while reading", async () => {
    const body = JSON.stringify({ name: "x".repeat(100) });
    const byLength = await handler.fetch(post("jobs.enqueue", body, { "content-length": "120" }));
    expect(byLength.status).toBe(413);
    expect(((await byLength.json()) as { failure: { why: string } }).failure.why).toContain(
      "64 bytes",
    );
    const streamed = new Request("http://jobs.test/operations/jobs.enqueue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await handler.fetch(streamed)).status).toBe(413);
    // The other route keeps the handler's limit.
    expect((await handler.fetch(post("jobs.list", JSON.stringify({ pad: body })))).status).toBe(
      200,
    );
  });

  it("is a success to the typed client and the remote registry", async () => {
    const client = createClient<typeof registry>({
      baseUrl: "http://jobs.test/operations",
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    });
    expect(await client.jobs.enqueue({ name: "a" })).toMatchObject({ ok: true });
    const manifest = await manifestOf(handler);
    const remote = createRemoteRegistry({
      manifest,
      baseUrl: "http://jobs.test/operations",
      callers: ["http"],
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    });
    expect(await remote.call("jobs.enqueue", { name: "a" }, ctx)).toMatchObject({
      ok: true,
      output: { id: "a" },
    });
  });

  it.each([
    [{ status: 199 }, "http.status 199 is not a success status, 200 to 299."],
    [{ status: 204 }, "http.status 204 cannot carry the JSON result. Use 200 instead."],
    [{ status: 205 }, "http.status 205 cannot carry the JSON result. Use 200 instead."],
    [{ status: 301 }, "http.status 301 is not a success status, 200 to 299."],
    [{ status: 202.5 }, "http.status 202.5 is not a success status, 200 to 299."],
    [{ maxBytes: 0 }, "http.maxBytes 0 is not a positive whole number of bytes."],
    [{ maxBytes: 1.5 }, "http.maxBytes 1.5 is not a positive whole number of bytes."],
  ])("rejects %j at definition", (entry, message) => {
    expect(definitionError({ http: entry })).toBe(`jobs.enqueue: ${message}`);
  });

  it("cannot go with exclude.http", () => {
    expect(definitionError({ exclude: { http: "Not over HTTP: run it from the CLI." } })).toBe(
      "jobs.enqueue: it has both an `http` entry and `exclude.http`; keep one.",
    );
  });
});
