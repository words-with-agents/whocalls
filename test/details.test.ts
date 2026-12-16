import { PassThrough } from "node:stream";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { createCli } from "../src/cli.ts";
import { createClient } from "../src/client.ts";
import { createHttpHandler } from "../src/http.ts";
import { createRegistry, defineOperation, OperationError } from "../src/index.ts";
import { createMcpServer, toolOf } from "../src/mcp.ts";
import { createRemoteRegistry, fetchManifest } from "../src/remote.ts";

const details = { holder: { id: "u2", since: 1700000000 }, retry: [1, 2], queued: null };

const lock = defineOperation()({
  name: "docs.lock",
  kind: "write",
  description: "Locks the document.",
  input: toStandardJsonSchema(v.object({})),
  output: toStandardJsonSchema(v.object({})),
  run: () => {
    throw new OperationError({
      code: "LEASE_HELD",
      why: "Someone else holds it.",
      status: 409,
      changed: "no",
      details,
    });
  },
  report: () => "Locked.",
  mcp: { tool: "lock_document", title: "Lock a document" },
});

const registry = createRegistry([lock], {
  name: "docs",
  version: "1.0.0",
  callers: ["cli", "mcp", "http"],
  docs: () => "https://docs.test/errors",
});
const host = { context: () => ({ app: undefined }) };
const handler = createHttpHandler(registry, host);
const fetcher: typeof fetch = (input, init) => handler.fetch(new Request(input, init));
const baseUrl = "http://docs.test/operations";
const failed = { ok: false, failure: { code: "LEASE_HELD", details } };

it("is on the failure of registry.call, next to the docs the registry adds", async () => {
  expect(await registry.call("docs.lock", {}, { caller: "http", app: undefined })).toMatchObject({
    ok: false,
    failure: { details, docs: "https://docs.test/errors" },
  });
});

it("reaches an HTTP caller and the typed client", async () => {
  expect(
    await createClient<typeof registry>({ baseUrl, fetch: fetcher }).docs.lock({}),
  ).toMatchObject(failed);
});

it("comes back through a remote registry", async () => {
  const remote = createRemoteRegistry({
    manifest: await fetchManifest({ baseUrl, fetch: fetcher }),
    baseUrl,
    fetch: fetcher,
    callers: ["http"],
  });
  expect(await remote.call("docs.lock", {}, { caller: "http", app: undefined })).toMatchObject(
    failed,
  );
});

it("is in MCP structuredContent, which the outputSchema allows", async () => {
  const response = await createMcpServer(registry, host).handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "lock_document", arguments: {} },
  });
  expect(response).toMatchObject({ result: { isError: true, structuredContent: failed } });
  expect(toolOf(lock).outputSchema).toMatchObject({
    oneOf: [{}, { properties: { failure: { properties: { details: { type: "object" } } } } }],
  });
});

async function cli(tty: boolean, argv: string[]) {
  let stdout = "";
  let stderr = "";
  const stdin = Object.assign(new PassThrough(), { isTTY: tty });
  stdin.end();
  await createCli(registry, {
    ...host,
    io: {
      env: {},
      stdin,
      stdout: { write: (chunk) => void (stdout += chunk), isTTY: tty },
      stderr: { write: (chunk) => void (stderr += chunk), isTTY: tty },
    },
  }).run(argv);
  return { stdout, stderr };
}

it("is in the CLI's --json output and not in what a person reads", async () => {
  expect(JSON.parse((await cli(false, ["docs", "lock", "--json"])).stdout)).toMatchObject(failed);
  const person = await cli(true, ["docs", "lock"]);
  expect(person.stderr).toContain("Someone else holds it.");
  expect(person.stdout + person.stderr).not.toContain("holder");
});
