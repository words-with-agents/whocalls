// One registry, four interfaces: the same call gives the same Result through each.
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { checkInterfaces, uiSurface } from "../src/check.ts";
import { createCli } from "../src/cli.ts";
import { createClient } from "../src/client.ts";
import { createHttpHandler } from "../src/http.ts";
import type { HostContext, Result } from "../src/index.ts";
import { createMcpServer, type JsonRpcResponse } from "../src/mcp.ts";
import { commandOf } from "../src/registry.ts";
import { scanClientCalls } from "../src/vite.ts";
import { createApp, type App } from "./example/app.ts";
import { registry } from "./example/registry.ts";

let app = createApp();
let readOnly = false;
const context = (): HostContext<App> => ({ app, user: { id: "u1" }, readOnly });

let stdout = "";
const cli = createCli(registry, {
  context,
  io: {
    env: {},
    stdin: Object.assign(new PassThrough(), { isTTY: false }).end(),
    // A pipe, so the CLI prints the Result as JSON.
    stdout: { write: (chunk) => void (stdout += chunk), isTTY: false },
    stderr: { write: () => {}, isTTY: false },
  },
});
const mcp = createMcpServer(registry, { context });
const http = createHttpHandler(registry, { context });
const client = createClient<typeof registry>({
  baseUrl: "https://flags.example/operations",
  fetch: (input, init) => http.fetch(new Request(input, init)),
});

const MODERN = "2026-07-28";

async function viaCli(name: string, input: unknown): Promise<Result> {
  stdout = "";
  await cli.run([...commandOf(registry.get(name)!), "--input", JSON.stringify(input)]);
  return JSON.parse(stdout) as Result;
}

async function viaMcp(name: string, input: Record<string, unknown>): Promise<Result> {
  const tool = registry.get(name)?.mcp;
  if (!tool || !("tool" in tool)) throw new Error(`${name} is not an MCP tool`);
  const response = await mcp.fetch(
    new Request("https://flags.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN,
        "mcp-method": "tools/call",
        "mcp-name": tool.tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool.tool,
          arguments: input,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  const body = (await response.json()) as JsonRpcResponse;
  if ("error" in body) throw new Error(JSON.stringify(body.error));
  return body.result.structuredContent as Result;
}

async function viaHttp(name: string, input: unknown): Promise<Result> {
  const response = await http.fetch(
    new Request(`https://flags.example/operations/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
  return (await response.json()) as Result;
}

const viaClient = (name: string, input: Record<string, unknown>): Promise<Result> =>
  client.call(name as "flags.find", input);

/** The Result of one call through every interface, each against a fresh app. */
async function everyInterface(name: string, input: Record<string, unknown>, mode = false) {
  const results: Record<string, Result> = {};
  for (const [label, via] of Object.entries({ viaCli, viaMcp, viaHttp, viaClient })) {
    app = createApp();
    readOnly = mode;
    // Durations differ from run to run, and nothing else should.
    results[label] = { ...(await via(name, input)), durationMs: 0 };
  }
  readOnly = false;
  return results;
}

function expectSame(results: Record<string, Result>): Result {
  const [first, ...rest] = Object.values(results);
  for (const result of rest) expect(result).toEqual(first);
  return first!;
}

describe("the flags example through CLI, MCP, HTTP and the client", () => {
  it("gives the same Result for a read", async () => {
    const result = expectSame(await everyInterface("flags.find", { environment: "staging" }));
    expect(result).toMatchObject({ ok: true, operation: "flags.find", changed: "no" });
  });

  it("gives the same Result for a write", async () => {
    const result = expectSame(
      await everyInterface("flags.set", { environment: "staging", flag: "checkout", state: "off" }),
    );
    expect(result).toMatchObject({
      ok: true,
      changed: "yes",
      message: "checkout is now off in staging.",
    });
  });

  it("gives the same Result for invalid input", async () => {
    const result = expectSame(
      await everyInterface("flags.set", { environment: "moon", flag: "checkout", state: "off" }),
    );
    expect(result).toMatchObject({ ok: false, failure: { code: "WHOCALLS_INVALID_INPUT" } });
  });

  it("gives the same Result in read-only mode", async () => {
    const input = { environment: "staging", flag: "checkout", state: "off" };
    const result = expectSame(await everyInterface("flags.set", input, true));
    expect(result).toMatchObject({ ok: false, failure: { code: "WHOCALLS_READ_ONLY" } });
  });

  it("gives the same Result for an operation that needs approval, but for how to approve", async () => {
    const results = await everyInterface("flags.set", {
      environment: "production",
      flag: "checkout",
      state: "off",
    });
    // The CLI says how a person approves at a terminal; the others point at the approval URL.
    const withoutFix = Object.fromEntries(
      Object.entries(results).map(([label, result]) => [
        label,
        result.ok ? result : { ...result, failure: { ...result.failure, fix: "" } },
      ]),
    );
    const result = expectSame(withoutFix);
    expect(result).toMatchObject({
      ok: false,
      changed: "no",
      failure: {
        code: "WHOCALLS_APPROVAL_REQUIRED",
        approvalUrl: expect.stringContaining("operation=flags.set"),
      },
    });
    expect(results.viaCli).toMatchObject({ failure: { fix: expect.stringContaining("--yes") } });
  });

  it("reports no problem between the registry and what the four interfaces serve", () => {
    const ui = uiSurface(
      scanClientCalls({ root: join(import.meta.dirname, "fixtures/ui"), include: ["complete"] }),
    );
    const { problems } = checkInterfaces(registry, {
      mcp: mcp.surface(),
      http: http.surface(),
      cli: cli.surface(),
      ui,
    });
    expect(problems).toEqual([]);
  });
});
