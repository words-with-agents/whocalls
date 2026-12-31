import { describe, expect, it, vi } from "vite-plus/test";
import { checkInterfaces, httpSurface } from "../src/check.ts";
import { CALLER_HEADER, createHttpHandler, failureStatus, type HttpOptions } from "../src/http.ts";
import type { HttpAccess, HttpManifest } from "../src/interfaces.ts";
import { createRegistry, type CallEvent, type HostContext, type Result } from "../src/index.ts";
import { createApp, type App } from "./example/app.ts";
import { grantKey, operations, registry } from "./example/registry.ts";

const url = (path: string) => `https://flags.example${path}`;
const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function setup(app: App = createApp("operator"), extra: Partial<HttpOptions<App>> = {}) {
  const handler = createHttpHandler(registry, {
    context: () => ({ app, user: { id: "u1" } }),
    ...extra,
  });
  return { app, handler };
}

async function result(response: Response): Promise<Result> {
  return (await response.json()) as Result;
}

function failureOf(body: Result) {
  if (body.ok) throw new Error("expected a failure");
  return body.failure;
}

describe("POST <base>/<operation>", () => {
  it("runs the operation through the registry and returns the Result", async () => {
    const { handler, app } = setup();
    const response = await handler.fetch(
      new Request(
        url("/operations/flags.set"),
        json({ environment: "staging", flag: "checkout", state: "off" }),
      ),
    );
    expect(response.status).toBe(200);
    expect(await result(response)).toMatchObject({
      ok: true,
      operation: "flags.set",
      changed: "yes",
      message: "checkout is now off in staging.",
    });
    expect(app.store.flags[0]?.state).toBe("off");
  });

  it.each([
    ["invalid input", "flags.set", { environment: "mars" }, 400, "WHOCALLS_INVALID_INPUT"],
    ["an unknown operation", "flags.sett", {}, 404, "WHOCALLS_UNKNOWN_OPERATION"],
    ["an agent refused by allow", "keys.rotate", {}, 403, "WHOCALLS_NOT_ALLOWED"],
    [
      "a handler's own failure, with the status it set",
      "flags.set",
      { environment: "staging", flag: "nope", state: "on" },
      404,
      "FLAG_NOT_FOUND",
    ],
    [
      "approval required",
      "flags.set",
      { environment: "production", flag: "checkout", state: "off" },
      409,
      "WHOCALLS_APPROVAL_REQUIRED",
    ],
  ] as const)("maps %s to %s", async (_label, name, input, status, code) => {
    const { handler } = setup(createApp("operator"), {
      context: () => ({ app: createApp("operator"), actor: { id: "a1", kind: "agent" } }),
    });
    const response = await handler.fetch(new Request(url(`/operations/${name}`), json(input)));
    const body = await result(response);
    expect(response.status).toBe(status);
    expect(failureOf(body).code).toBe(code);
  });

  it("maps a role that may not write to 403 with what it needs", async () => {
    const { handler } = setup(createApp("viewer"));
    const response = await handler.fetch(
      new Request(
        url("/operations/flags.set"),
        json({ environment: "staging", flag: "checkout", state: "off" }),
      ),
    );
    expect(response.status).toBe(403);
    expect(failureOf(await result(response))).toMatchObject({
      code: "WHOCALLS_NOT_ALLOWED",
      needs: "the operator role",
    });
  });

  it("refuses writes in read-only mode and still serves reads and dry runs", async () => {
    const { handler, app } = setup(createApp("operator"), {
      context: () => ({ app: createApp("operator"), readOnly: true }),
    });
    const write = await handler.fetch(
      new Request(
        url("/operations/flags.set"),
        json({ environment: "staging", flag: "checkout", state: "off" }),
      ),
    );
    expect(write.status).toBe(403);
    expect(failureOf(await result(write)).code).toBe("WHOCALLS_READ_ONLY");
    const read = await handler.fetch(new Request(url("/operations/flags.find"), json({})));
    expect(read.status).toBe(200);
    const dryRun = await handler.fetch(
      new Request(url("/operations/cache.clear"), json({ dryRun: true })),
    );
    expect(dryRun.status).toBe(200);
    expect(app.store.cacheClears).toBe(0);
  });

  it("maps a timeout to 504", async () => {
    const slow = createHttpHandler(
      {
        ...registry,
        call: (async (name: string): Promise<Result> => ({
          ok: false,
          operation: name,
          changed: "unknown",
          failure: { code: "WHOCALLS_TIMEOUT", why: "took too long" },
          durationMs: 5,
        })) as typeof registry.call,
      },
      { context: () => ({ app: createApp() }) },
    );
    const response = await slow.fetch(new Request(url("/operations/flags.find"), json({})));
    expect(response.status).toBe(504);
  });

  it("answers an operation the caller is excluded from with 404 and the reason", async () => {
    const { handler } = setup();
    const response = await handler.fetch(
      new Request(url("/operations/keys.rotate"), json({}, { "whocalls-caller": "ui" })),
    );
    expect(response.status).toBe(404);
    expect(failureOf(await result(response)).why).toMatch(/needs a person at a terminal/);
  });

  it("takes approval from the host, never from the input or the request", async () => {
    const { handler, app } = setup();
    const input = { environment: "production", flag: "checkout", state: "off" };
    const forged = await handler.fetch(
      new Request(
        url("/operations/flags.set"),
        json({ ...input, confirm: true, approved: true }, { "whocalls-confirmed": "true" }),
      ),
    );
    expect(forged.status).toBe(409);
    expect(app.store.flags[1]?.state).toBe("on");
  });

  it("answers a body that is not JSON with 400", async () => {
    const { handler } = setup();
    const response = await handler.fetch(
      new Request(url("/operations/flags.find"), { ...json({}), body: "{nope" }),
    );
    expect(response.status).toBe(400);
    expect(failureOf(await result(response)).code).toBe("WHOCALLS_INVALID_JSON");
  });

  it("answers a body past maxBytes with 413", async () => {
    const { handler } = setup(createApp(), { maxBytes: 8 });
    const response = await handler.fetch(
      new Request(url("/operations/flags.find"), json({ query: "checkout" })),
    );
    expect(response.status).toBe(413);
  });

  it("answers the wrong method with 405 and an Allow header", async () => {
    const { handler } = setup();
    const get = await handler.fetch(new Request(url("/operations/flags.find")));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const post = await handler.fetch(new Request(url("/operations"), json({})));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
  });

  it("answers a path outside the base with 404", async () => {
    const { handler } = setup();
    expect((await handler.fetch(new Request(url("/elsewhere/flags.find"), json({})))).status).toBe(
      404,
    );
  });

  it("serves a custom base", async () => {
    const { handler } = setup(createApp(), { base: "/api/" });
    expect((await handler.fetch(new Request(url("/api/flags.find"), json({})))).status).toBe(200);
    expect((await handler.fetch(new Request(url("/operations/flags.find"), json({})))).status).toBe(
      404,
    );
  });
});

describe("the caller", () => {
  it("is http, and ui with the header, and both reach onCall", async () => {
    const events: CallEvent[] = [];
    const audited = createRegistry(operations, {
      ...registry.options,
      onCall: (event) => void events.push(event),
    });
    const handler = createHttpHandler(audited, { context: () => ({ app: createApp() }) });
    await handler.fetch(new Request(url("/operations/flags.find"), json({})));
    await handler.fetch(
      new Request(url("/operations/flags.find"), json({}, { "whocalls-caller": "ui" })),
    );
    expect(events.map((event) => event.caller)).toEqual(["http", "ui"]);
  });

  it("is http when the registry does not serve ui", async () => {
    const events: CallEvent[] = [];
    const noUi = createRegistry([operations[0]], {
      name: "flags",
      version: "1.0.0",
      callers: ["http"],
      onCall: (event) => void events.push(event),
    });
    const handler = createHttpHandler(noUi, { context: () => ({ app: createApp() }) });
    await handler.fetch(
      new Request(url("/operations/flags.find"), json({}, { "whocalls-caller": "ui" })),
    );
    expect(events.map((event) => event.caller)).toEqual(["http"]);
  });

  it("is what the host's `caller` says, and the header is ignored", async () => {
    const events: CallEvent[] = [];
    const audited = createRegistry(operations, {
      ...registry.options,
      onCall: (event) => void events.push(event),
    });
    const handler = createHttpHandler(audited, {
      context: () => ({ app: createApp() }),
      caller: async (request) => (request.headers.get("x-signed") === "mcp" ? "mcp" : "http"),
    });
    const post = (name: string, headers: Record<string, string>) =>
      handler.fetch(new Request(url(`/operations/${name}`), json({}, headers)));
    await post("flags.find", { "x-signed": "mcp", [CALLER_HEADER]: "ui" });
    await post("flags.find", { [CALLER_HEADER]: "ui" });
    expect(events.map((event) => event.caller)).toEqual(["mcp", "http"]);

    // The exclusions of that caller apply, to a call and to the manifest.
    const excluded = await post("cache.clear", { "x-signed": "mcp" });
    expect(excluded.status).toBe(404);
    expect(failureOf(await result(excluded)).code).toBe("WHOCALLS_EXCLUDED");
    const manifest = await handler.fetch(
      new Request(url("/operations"), { headers: { "x-signed": "mcp" } }),
    );
    const { operations: listed, denied } = (await manifest.json()) as HttpManifest;
    expect([...listed, ...denied].map((op) => op.name)).not.toContain("cache.clear");
  });

  it("passes the host's actor and user to the call", async () => {
    const onCall = vi.fn();
    const audited = createRegistry(operations, { ...registry.options, onCall });
    const handler = createHttpHandler(audited, {
      context: () => ({
        app: createApp(),
        user: { id: "u1" },
        actor: { id: "bot", kind: "agent" },
      }),
    });
    await handler.fetch(new Request(url("/operations/flags.find"), json({})));
    expect(onCall.mock.calls[0]?.[0]).toMatchObject({ user: { id: "u1" }, actor: { id: "bot" } });
  });
});

describe("a refusal from approval.check", () => {
  it("answers with the host's own code and status", async () => {
    const gated = createRegistry(operations, {
      ...registry.options,
      approval: { check: () => ({ code: "FROZEN", why: "Releases are frozen.", status: 423 }) },
    });
    const app = createApp();
    const handler = createHttpHandler(gated, { context: () => ({ app }) });
    const response = await handler.fetch(
      new Request(
        url("/operations/flags.set"),
        json({ environment: "production", flag: "checkout", state: "off" }),
      ),
    );
    expect(response.status).toBe(423);
    expect(failureOf(await result(response))).toEqual({
      code: "FROZEN",
      why: "Releases are frozen.",
      status: 423,
    });
  });
});

describe("failureStatus", () => {
  it.each([
    ["WHOCALLS_INVALID_INPUT", 400],
    ["WHOCALLS_APPROVAL_REQUIRED", 409],
    ["WHOCALLS_CANCELLED", 499],
    ["WHOCALLS_TIMEOUT", 504],
    ["WHOCALLS_BODY_TOO_LARGE", 413],
    ["WHOCALLS_HOST_FAILED", 500],
    ["FLAG_LOCKED", 500],
  ])("gives %s %i", (code, status) => {
    expect(failureStatus(code)).toBe(status);
  });
});

describe("GET <base>", () => {
  async function manifest(
    handler: ReturnType<typeof setup>["handler"],
    headers: Record<string, string> = {},
  ) {
    const response = await handler.fetch(new Request(url("/operations"), { headers }));
    expect(response.status).toBe(200);
    return (await response.json()) as HttpManifest;
  }

  it("lists what registry.list lists for the same context", async () => {
    const { handler, app } = setup();
    const body = await manifest(handler);
    const ctx = { caller: "http", app, user: { id: "u1" } };
    expect(body.name).toBe("flags");
    expect(body.operations.map((op) => op.name)).toEqual(
      (await registry.list(ctx)).map((op) => op.name),
    );
    expect(body.operations[0]).toMatchObject({
      name: "flags.find",
      kind: "read",
      inputSchema: { type: "object" },
    });
  });

  it("names what this caller is refused, and what it needs", async () => {
    const { handler } = setup(createApp("viewer"));
    const body = await manifest(handler);
    expect(body.operations.map((op) => op.name)).toEqual(["flags.find", "flags.export"]);
    expect(body.denied.map(({ name, needs }) => [name, needs])).toEqual([
      ["flags.set", "the operator role"],
      ["notices.post", "the operator role"],
      ["cache.clear", "the operator role"],
      ["keys.rotate", "the operator role"],
    ]);
    expect(body.denied[0]).toMatchObject({ kind: "write", inputSchema: { type: "object" } });
  });

  it("hides what the caller cannot call: ui does not see keys.rotate, a viewer sees reads", async () => {
    const { handler } = setup();
    expect((await manifest(handler)).operations.map((op) => op.name)).toContain("keys.rotate");
    expect(
      (await manifest(handler, { "whocalls-caller": "ui" })).operations.map((op) => op.name),
    ).not.toContain("keys.rotate");
    const viewer = setup(createApp("viewer"));
    expect((await manifest(viewer.handler)).operations.map((op) => op.name)).toEqual([
      "flags.find",
      "flags.export",
    ]);
  });

  it("lists only reads and dry-runnable operations in read-only mode", async () => {
    const { handler } = setup(createApp(), {
      context: () => ({ app: createApp(), readOnly: true }),
    });
    expect((await manifest(handler)).operations.map((op) => op.name)).toEqual([
      "flags.find",
      "flags.export",
      "cache.clear",
    ]);
  });
});

describe("GET <base>?view=access", () => {
  it.each([
    ["an operator", "operator", false],
    ["a denied viewer", "viewer", false],
    ["a read-only operator", "operator", true],
  ] as const)("gives %s the manifest's names and needs, and nothing else", async (_, role, ro) => {
    const { handler } = setup(createApp(role));
    const get = async (path: string) => {
      const headers: Record<string, string> = ro ? { "whocalls-read-only": "1" } : {};
      const response = await handler.fetch(new Request(url(path), { headers }));
      expect(response.status).toBe(200);
      return response.json();
    };
    const full = (await get("/operations")) as HttpManifest;
    expect(full.denied.length > 0).toBe(role === "viewer" || ro);
    const access: HttpAccess = {
      operations: full.operations.map(({ name }) => ({ name })),
      denied: full.denied.map(({ name, needs }) => ({ name, needs })),
    };
    expect(await get("/operations?view=access")).toEqual(access);
    // Asked one by one, each operation gets exactly its entry of the full view, and a hidden one gets none.
    for (const { name } of registry.operations) {
      expect(await get(`/operations?view=access&operation=${name}`)).toEqual({
        operations: access.operations.filter((entry) => entry.name === name),
        denied: access.denied.filter((entry) => entry.name === name),
      });
    }
  });

  const accessOf = async (handler: ReturnType<typeof setup>["handler"], operation: string) => {
    const query = new URLSearchParams({ view: "access", operation });
    const response = await handler.fetch(
      new Request(url(`/operations?${query.toString()}`), { headers: { [CALLER_HEADER]: "ui" } }),
    );
    return { status: response.status, body: await response.json() };
  };

  it("answers an operation excluded for the caller like one that does not exist", async () => {
    const { handler } = setup();
    const nothing = { status: 200, body: { operations: [], denied: [] } };
    // keys.rotate is excluded for `ui`.
    for (const name of ["keys.rotate", "keys.nope", "keys", "", "flags.set&operation=flags.find"]) {
      expect(await accessOf(handler, name)).toEqual(nothing);
    }
  });

  it("narrows a custom registry that has only the public methods", async () => {
    const custom = { ...registry };
    const handler = createHttpHandler(custom, { context: () => ({ app: createApp("viewer") }) });
    expect((await accessOf(handler, "flags.find")).body).toEqual({
      operations: [{ name: "flags.find" }],
      denied: [],
    });
    expect((await accessOf(handler, "flags.set")).body).toEqual({
      operations: [],
      denied: [{ name: "flags.set", needs: "the operator role" }],
    });
  });

  it("fails without the error's text when allow throws for the named operation", async () => {
    const throwing = createRegistry(operations, {
      ...registry.options,
      allow: () => Promise.reject(new Error("db password hunter2")),
    });
    const handler = createHttpHandler(throwing, { context: () => ({ app: createApp() }) });
    const { status, body } = await accessOf(handler, "flags.find");
    expect(status).toBe(500);
    expect(body).toMatchObject({ failure: { code: "WHOCALLS_HOST_FAILED" } });
    expect(JSON.stringify(body)).not.toContain("hunter2");
  });
});

describe("with the check", () => {
  it("surface() has one entry per operation served over http", () => {
    const { handler } = setup();
    expect(handler.surface().map((route) => route.id)).toEqual(
      registry.operations.map((op) => op.name),
    );
  });

  it("reports no problem for the routes, and the manifest gives the same entries", async () => {
    const { handler } = setup();
    const manifest = (await (
      await handler.fetch(new Request(url("/operations")))
    ).json()) as HttpManifest;
    expect(
      httpSurface(manifest)
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(
      handler
        .surface()
        .map((route) => route.id)
        .sort(),
    );
    const { problems } = checkInterfaces(registry, { http: handler.surface() });
    expect(problems.filter((problem) => problem.caller === "http")).toEqual([]);
  });

  it("grants approval only through the host", async () => {
    const { handler, app } = setup();
    const input = { environment: "production", flag: "checkout", state: "off" };
    const first = await handler.fetch(new Request(url("/operations/flags.set"), json(input)));
    const hash =
      new URL(failureOf(await result(first)).approvalUrl ?? "").searchParams.get("input") ?? "";
    app.grants.add(grantKey("flags.set", hash, undefined));
    const second = await handler.fetch(new Request(url("/operations/flags.set"), json(input)));
    expect(second.status).toBe(200);
  });
});

describe("what a request may not decide", () => {
  const production = { environment: "production", flag: "checkout", state: "off" };

  it("drops confirmedByPerson from the host context", async () => {
    const app = createApp("operator");
    const { handler } = setup(app, {
      context: () => ({ app, confirmedByPerson: true }) as HostContext<App>,
    });
    const response = await handler.fetch(
      new Request(url("/operations/flags.set"), json(production)),
    );
    expect(response.status).toBe(409);
    expect(app.store.flags[1]?.state).toBe("on");
  });

  it("refuses a body not typed as JSON with 415, before it runs", async () => {
    const { app, handler } = setup();
    const response = await handler.fetch(
      new Request(url("/operations/flags.set"), {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ environment: "staging", flag: "checkout", state: "off" }),
      }),
    );
    expect(response.status).toBe(415);
    expect(failureOf(await result(response)).code).toBe("WHOCALLS_UNSUPPORTED_MEDIA_TYPE");
    expect(app.store.flags[0]?.state).toBe("on");
  });

  it("refuses a foreign Origin with 403, and takes its own and the listed ones", async () => {
    const { handler } = setup(createApp("operator"), { origins: ["https://console.example"] });
    const from = (origin: string, init: RequestInit = json({})) =>
      handler.fetch(
        new Request(url("/operations/flags.find"), {
          ...init,
          headers: { ...(init.headers as Record<string, string>), origin },
        }),
      );
    const foreign = await from("https://evil.example");
    expect(foreign.status).toBe(403);
    expect(failureOf(await result(foreign)).code).toBe("WHOCALLS_FORBIDDEN_ORIGIN");
    expect((await from("https://evil.example", { method: "GET" })).status).toBe(403);
    expect((await from("https://flags.example")).status).toBe(200);
    expect((await from("https://console.example")).status).toBe(200);
  });

  it("reads an empty body as the empty input", async () => {
    const { handler } = setup();
    const response = await handler.fetch(
      new Request(url("/operations/flags.find"), {
        method: "POST",
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(200);
    expect((await result(response)).ok).toBe(true);
  });

  it("refuses a content-length past maxBytes without reading the body", async () => {
    const { handler } = setup(createApp(), { maxBytes: 8 });
    const pull = vi.fn();
    const response = await handler.fetch(
      new Request(url("/operations/flags.find"), {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "100" },
        body: new ReadableStream({ pull }, { highWaterMark: 0 }),
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(pull).not.toHaveBeenCalled();
  });

  it("stops reading a body without a length once it passes maxBytes", async () => {
    const { handler } = setup(createApp(), { maxBytes: 8 });
    const cancel = vi.fn();
    let pulls = 0;
    // Ten chunks of five bytes, and no content-length to refuse it by.
    const long = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 10) controller.close();
        else controller.enqueue(new TextEncoder().encode(pulls === 1 ? '"aaaa' : "aaaaa"));
      },
      cancel,
    });
    const response = await handler.fetch(
      new Request(url("/operations/flags.find"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: long,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalled();
    expect(pulls).toBeLessThan(5);
  });

  it("answers a throwing context or allow with 500 and WHOCALLS_HOST_FAILED, without the message", async () => {
    const { handler } = setup(createApp(), {
      context: () => {
        throw new Error("token sk-123");
      },
    });
    const response = await handler.fetch(new Request(url("/operations/flags.find"), json({})));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      ok: false,
      operation: "flags.find",
      changed: "no",
      failure: { code: "WHOCALLS_HOST_FAILED" },
    });
    expect(text).not.toContain("sk-123");
    expect((await handler.fetch(new Request(url("/operations")))).status).toBe(500);

    const denying = createRegistry(operations, {
      ...registry.options,
      allow: () => {
        throw new Error("token sk-123");
      },
    });
    const app = createApp();
    const allowThrows = createHttpHandler(denying, { context: () => ({ app }) });
    const refused = await allowThrows.fetch(new Request(url("/operations/flags.find"), json({})));
    expect(refused.status).toBe(500);
    expect(failureOf(await result(refused)).code).toBe("WHOCALLS_HOST_FAILED");
  });

  it("evaluates allow once per served operation when building GET <base>", async () => {
    const allow = vi.fn(() => true as const);
    const counted = createRegistry(operations, { ...registry.options, allow });
    const app = createApp("operator");
    const handler = createHttpHandler(counted, { context: () => ({ app, user: { id: "u1" } }) });
    const response = await handler.fetch(new Request(url("/operations")));
    expect(response.status).toBe(200);
    const body = (await response.json()) as HttpManifest;
    expect(allow).toHaveBeenCalledTimes(body.operations.length + body.denied.length);
  });
});
