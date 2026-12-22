import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { createClient } from "../src/client.ts";
import { createHttpHandler } from "../src/http.ts";
import { createRegistry, type CallEvent, type Result, type ResultOf } from "../src/index.ts";
import { createApp } from "./example/app.ts";
import type { Flag } from "./example/app.ts";
import { operations, registry } from "./example/registry.ts";

const seen: Request[] = [];
const events: CallEvent[] = [];
const audited = createRegistry(operations, {
  ...registry.options,
  onCall: (event) => void events.push(event),
});
const app = createApp("operator");
const handler = createHttpHandler(audited, { context: () => ({ app }) });

// No network port: the client's fetch goes straight to the handler.
const viaHandler: typeof fetch = (input, init) => {
  const request = new Request(
    new URL(input instanceof Request ? input.url : input.toString(), "https://flags.example"),
    init,
  );
  seen.push(request.clone());
  return handler.fetch(request);
};

const client = createClient<typeof registry>({ baseUrl: "/operations", fetch: viaHandler });

describe("createClient", () => {
  it("posts client.flags.set to <base>/flags.set and returns the typed Result", async () => {
    const result = await client.flags.set({
      environment: "staging",
      flag: "checkout",
      state: "off",
    });
    expect(result).toMatchObject({ ok: true, operation: "flags.set", changed: "yes" });
    expect(seen.at(-1)?.method).toBe("POST");
    expect(new URL(seen.at(-1)?.url ?? "").pathname).toBe("/operations/flags.set");
    expectTypeOf(result).toEqualTypeOf<ResultOf<Flag, "write">>();
  });

  it("returns a failure as a Result, not a throw", async () => {
    const result = await client.flags.set({
      environment: "production",
      flag: "checkout",
      state: "off",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("WHOCALLS_APPROVAL_REQUIRED");
  });

  it("calls by name too, with the same types", async () => {
    const result = await client.call("flags.find", { environment: "staging" });
    expect(result.ok && result.output.flags.map((flag) => flag.flag)).toEqual(["checkout"]);
    expectTypeOf(result).toEqualTypeOf<Result<{ flags: Flag[] }>>();
  });

  it("sends the headers it was given, and the ui caller only when asked", async () => {
    const asUi = createClient<typeof registry>({
      baseUrl: "https://flags.example/operations/",
      fetch: viaHandler,
      caller: "ui",
      headers: { authorization: "Bearer t" },
    });
    await asUi.flags.find({});
    const request = seen.at(-1);
    expect(request?.headers.get("whocalls-caller")).toBe("ui");
    expect(request?.headers.get("authorization")).toBe("Bearer t");
    expect(request?.headers.get("content-type")).toBe("application/json");
    await client.flags.find({});
    expect(seen.at(-1)?.headers.has("whocalls-caller")).toBe(false);
  });

  it("reaches onCall as the ui caller, and gets the exclusion for a ui-excluded operation", async () => {
    const asUi = createClient<typeof registry>({
      baseUrl: "/operations",
      fetch: viaHandler,
      caller: "ui",
    });
    const rotated = await asUi.keys.rotate({});
    expect(rotated.ok).toBe(false);
    if (!rotated.ok) expect(rotated.failure.code).toBe("WHOCALLS_EXCLUDED");
    expect(events.at(-1)?.caller).toBe("ui");
  });

  it("uses the global fetch when none is given", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = viaHandler;
    try {
      const result = await createClient<typeof registry>({ baseUrl: "/operations" }).flags.find({});
      expect(result.ok).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("a call's signal and an answer that is not a Result", () => {
  it("passes the call's signal to fetch, through a path and through call", async () => {
    const client = createClient<typeof registry>({
      baseUrl: "/operations",
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    const controller = new AbortController();
    const { signal } = controller;
    const calls = [client.flags.find({}, { signal }), client.call("flags.find", {}, { signal })];
    const settled = Promise.allSettled(calls);
    // The client awaits `headers` before it calls fetch.
    await new Promise((resolve) => setTimeout(resolve));
    const reason = new Error("the user left");
    controller.abort(reason);
    expect(await settled).toEqual([
      { status: "rejected", reason },
      { status: "rejected", reason },
    ]);
  });

  it("keeps a refusal made before the handler knows the operation", async () => {
    const foreign = createClient<typeof registry>({
      baseUrl: "/operations",
      fetch: viaHandler,
      headers: { origin: "https://other.example" },
    });
    expect(await foreign.flags.find({})).toMatchObject({
      ok: false,
      operation: "",
      changed: "no",
      failure: { code: "WHOCALLS_FORBIDDEN_ORIGIN" },
    });
  });

  it.each([
    ["an HTML page from a proxy", "<html>Bad gateway</html>", 502, 502],
    ["an empty body", "", 401, 401],
    ["a login page with a 200", "<html>Sign in</html>", 200, 502],
    ["JSON that is not a Result", '{"error":"unauthorized"}', 401, 401],
    ["a generic acknowledgement", '{"ok":true}', 200, 502],
    [
      "a failure without a reason",
      '{"ok":false,"operation":"flags.find","changed":"no","durationMs":1,"failure":{"code":"DENIED"}}',
      403,
      403,
    ],
    [
      "a failure for a different operation",
      '{"ok":false,"operation":"flags.set","changed":"no","durationMs":1,"failure":{"code":"NOT_FOUND","why":"No such flag."}}',
      404,
      404,
    ],
    ["a refusal without a failure", '{"ok":false,"code":"NOT_FOUND"}', 404, 404],
  ])("returns a failure for %s", async (_what, body, answered, status) => {
    const client = createClient<typeof registry>({
      baseUrl: "/operations",
      fetch: async () => new Response(body, { status: answered }),
    });
    expect(await client.flags.find({})).toMatchObject({
      ok: false,
      operation: "flags.find",
      changed: "unknown",
      failure: {
        code: "WHOCALLS_BAD_RESPONSE",
        why: `/operations answered flags.find with HTTP ${answered} and no whocalls Result.`,
        status,
      },
    });
  });
});

describe("createClient as a value", () => {
  it("is not a thenable, so an async function can return it", async () => {
    const returned = await (async () => client)();
    expect(returned).toBe(client);
    expect(Reflect.get(client.flags, "then")).toBeUndefined();
  });

  it("takes headers from a function, sync or async, on every call", async () => {
    let calls = 0;
    const withToken = createClient<typeof registry>({
      baseUrl: "/operations",
      fetch: viaHandler,
      headers: async () => ({ authorization: `Bearer ${++calls}` }),
    });
    await withToken.flags.find({});
    await withToken.flags.find({});
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer 2");
    const sync = createClient<typeof registry>({
      baseUrl: "/operations",
      fetch: viaHandler,
      headers: () => new Headers({ "x-team": "flags" }),
    });
    await sync.flags.find({});
    expect(seen.at(-1)?.headers.get("x-team")).toBe("flags");
  });
});

describe("the client's types come from the registry type only", () => {
  it("rejects a wrong operation name and a wrong input", () => {
    const never = () => {
      // @ts-expect-error flags.destroy is not an operation
      void client.flags.destroy({});
      // @ts-expect-error nothing is called "flags"
      void client.flags({});
      // @ts-expect-error call takes an operation name
      void client.call("flags.destroy", {});
      // @ts-expect-error "mars" is not an environment
      void client.flags.set({ environment: "mars", flag: "checkout", state: "on" });
      // @ts-expect-error state is required
      void client.flags.set({ environment: "staging", flag: "checkout" });
      // @ts-expect-error the same input check applies through call
      void client.call("flags.set", { environment: "staging" });
    };
    expect(never).toBeTypeOf("function");
  });

  it("types an input with defaults as what a caller may leave out", () => {
    expectTypeOf(client.flags.find).parameter(0).toEqualTypeOf<{
      query?: string | undefined;
      environment?: "staging" | "production" | undefined;
    }>();
  });
});
