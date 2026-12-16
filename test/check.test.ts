import { checkMcpToolList } from "is-mcp-ok";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  checkBoundary,
  checkInterfaces,
  cliSurface,
  httpSurface,
  mcpSurface,
  uiSurface,
  type BoundaryAdapter,
  type ClientScan,
  type CliCommand,
  type HttpManifest,
  type McpTool,
  type Problem,
  type SurfaceEntry,
} from "../src/check.ts";
import { createRegistry, type CallContext, type Result } from "../src/index.ts";
import { createApp, type App } from "./example/app.ts";
import { operations, registry } from "./example/registry.ts";

const described = (...names: string[]): McpTool["inputSchema"] => ({
  type: "object",
  properties: Object.fromEntries(
    names.map((name) => [name, { type: "string", description: `The ${name}.` }]),
  ),
});
const catalogTool = (name: string, readOnlyHint: boolean): McpTool => ({
  name,
  inputSchema: described("name"),
  annotations: { readOnlyHint },
});

// What the adapters will serve for the example, written out by hand.
const tools: McpTool[] = [
  {
    name: "find_flags",
    inputSchema: described("query", "environment"),
    annotations: { readOnlyHint: true },
  },
  {
    name: "set_flag",
    inputSchema: described("environment", "flag", "state"),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  catalogTool("search_operations", true),
  catalogTool("describe_operation", true),
  catalogTool("run_read_operation", true),
  catalogTool("run_write_operation", false),
];
const commands: CliCommand[] = registry.operations.map((op) => ({
  command: op.name.split("."),
  operation: op.name,
}));
const manifest: HttpManifest = {
  name: "flags",
  version: "1.2.3",
  operations: registry.operations.map((op) => ({
    name: op.name,
    kind: op.kind,
    summary: op.summary,
    description: op.description,
    inputSchema: {},
  })),
  denied: [],
};
const scan: ClientScan = {
  "src/pages/flags.vue": ["flags.find", "flags.set", "flags.find"],
  "src/pages/notices.vue": ["notices.post"],
  "src/pages/export.vue": ["flags.export"],
  "src/pages/cache.vue": ["cache.clear"],
};

function surfaces(changes: Partial<Record<string, SurfaceEntry[] | undefined>> = {}) {
  return {
    mcp: mcpSurface(registry, tools),
    cli: cliSurface(commands),
    http: httpSurface(manifest),
    ui: uiSurface(scan),
    ...changes,
  };
}

const codes = (problems: Problem[]) =>
  problems.map((problem) => [problem.code, problem.caller, problem.operation ?? problem.entry]);

describe("surface helpers", () => {
  it("maps a tool to its operation and every operation whose via names it", () => {
    expect(
      mcpSurface(registry, tools).map(({ id, ...rest }) => [
        id,
        "only" in rest ? "only" : rest.operations,
      ]),
    ).toEqual([
      ["find_flags", ["flags.find"]],
      ["set_flag", ["flags.set", "notices.post"]],
      ["search_operations", "only"],
      ["describe_operation", "only"],
      ["run_read_operation", ["flags.export"]],
      ["run_write_operation", "only"],
    ]);
  });

  it("maps commands, the manifest and the scan", () => {
    expect(cliSurface([{ command: ["flags", "set"], operation: "flags.set" }])).toEqual([
      { id: "flags set", operations: ["flags.set"] },
    ]);
    expect(httpSurface(manifest)[0]).toEqual({ id: "flags.find", operations: ["flags.find"] });
    expect(uiSurface(scan)[0]).toEqual({
      id: "src/pages/flags.vue",
      operations: ["flags.find", "flags.set"],
    });
  });
});

describe("checkInterfaces", () => {
  it("finds nothing when every interface serves or excludes every operation", () => {
    const { problems, matrix } = checkInterfaces(registry, surfaces());
    expect(problems).toEqual([]);
    expect(matrix).toMatch(/^\| operation +\| cli/);
  });

  it("MISSING: an operation neither served nor excluded", () => {
    const { problems } = checkInterfaces(
      registry,
      surfaces({
        mcp: mcpSurface(
          registry,
          tools.filter((tool) => tool.name !== "set_flag" && tool.name !== "run_read_operation"),
        ),
        http: httpSurface({ ...manifest, operations: manifest.operations.slice(1) }),
      }),
    );
    expect(codes(problems)).toEqual([
      ["MISSING", "mcp", "flags.set"],
      ["MISSING", "mcp", "notices.post"],
      ["MISSING", "mcp", "flags.export"],
      ["MISSING", "http", "flags.find"],
    ]);
    expect(problems[0]?.fix).toBe(
      "Serve it on mcp, or add exclude.mcp with why, and where to do it instead.",
    );
  });

  it("EXCLUDED_BUT_SERVED: an interface serves what the registry excludes for it", () => {
    const { problems } = checkInterfaces(
      registry,
      surfaces({ ui: uiSurface({ ...scan, "src/keys.vue": ["keys.rotate"] }) }),
    );
    expect(codes(problems)).toEqual([["EXCLUDED_BUT_SERVED", "ui", "keys.rotate"]]);
    expect(problems[0]?.why).toMatch(/needs a person at a terminal/);
  });

  it("UNKNOWN_ENTRY: an entry that reaches nothing and has no only reason", () => {
    const extra: McpTool = { name: "delete_everything", inputSchema: described() };
    const { problems } = checkInterfaces(
      registry,
      surfaces({
        mcp: mcpSurface(registry, [...tools, extra]),
        cli: [
          ...cliSurface(commands),
          { id: "flags login", only: "Signs the CLI in; other interfaces have their own session." },
          { id: "flags doctor", only: " " },
        ],
      }),
    );
    expect(codes(problems)).toEqual([
      ["UNKNOWN_ENTRY", "cli", "flags doctor"],
      ["UNKNOWN_ENTRY", "mcp", "delete_everything"],
    ]);
  });

  it("UNKNOWN_OPERATION: an entry names an operation the registry does not have", () => {
    const { problems } = checkInterfaces(
      registry,
      surfaces({
        cli: cliSurface([...commands, { command: ["flags", "remove"], operation: "flags.remove" }]),
        ui: uiSurface({
          ...scan,
          "src/pages/flags.vue": ["flags.find", "flags.set", "flags.delete"],
        }),
      }),
    );
    expect(codes(problems)).toEqual([
      ["UNKNOWN_OPERATION", "cli", "flags.remove"],
      ["UNKNOWN_OPERATION", "ui", "flags.delete"],
    ]);
  });

  it("NO_SURFACE: a served caller without a surface", () => {
    const { problems } = checkInterfaces(registry, surfaces({ http: undefined }));
    expect(codes(problems)).toEqual([["NO_SURFACE", "http", undefined]]);
    expect(problems[0]?.fix).toMatch(/http\.surface\(\)/);
  });

  it("MULTI_OPERATION_ACTION: a UI action that writes through several operations", () => {
    const { problems } = checkInterfaces(
      registry,
      surfaces({
        ui: uiSurface({
          ...scan,
          "src/pages/flags.vue": ["flags.find", "flags.set", "notices.post"],
        }),
      }),
    );
    expect(problems).toEqual([
      expect.objectContaining({ code: "MULTI_OPERATION_ACTION", severity: "warning" }),
    ]);
  });

  it("MCP shape: hints that disagree with the kind", () => {
    const wrong = tools.map((tool) =>
      tool.name === "set_flag" ? { ...tool, annotations: { readOnlyHint: false } } : tool,
    );
    const { problems } = checkInterfaces(registry, surfaces({ mcp: mcpSurface(registry, wrong) }));
    expect(problems).toEqual([
      expect.objectContaining({
        code: "MCP_HINT_MISMATCH",
        operation: "flags.set",
        why: "set_flag says idempotentHint: false, and flags.set is a write, idempotent operation.",
        fix: "Serve idempotentHint: true.",
      }),
    ]);
    const unmarked = tools.map((tool) =>
      tool.name === "find_flags" ? { ...tool, annotations: undefined } : tool,
    );
    expect(
      codes(checkInterfaces(registry, surfaces({ mcp: mcpSurface(registry, unmarked) })).problems),
    ).toEqual([["MCP_HINT_MISMATCH", "mcp", "flags.find"]]);
  });

  it("MCP shape: an input property without a description", () => {
    const bare = tools.map((tool) =>
      tool.name === "find_flags"
        ? {
            ...tool,
            inputSchema: { type: "object" as const, properties: { query: { type: "string" } } },
          }
        : tool,
    );
    const { problems } = checkInterfaces(registry, surfaces({ mcp: mcpSurface(registry, bare) }));
    expect(problems).toEqual([
      expect.objectContaining({
        code: "MCP_UNDESCRIBED_PROPERTY",
        severity: "warning",
        entry: "find_flags",
      }),
    ]);
  });

  it("MCP shape: more than 30 tools", () => {
    const many = Array.from({ length: 25 }, (_, i): McpTool => ({
      name: `tool_${i}`,
      inputSchema: described(),
    }));
    const mcp = [
      ...mcpSurface(registry, tools),
      ...many.map((tool) => ({ id: tool.name, only: "Test filler.", tool })),
    ];
    const { problems } = checkInterfaces(registry, surfaces({ mcp }));
    expect(codes(problems)).toEqual([["MCP_TOO_MANY_TOOLS", "mcp", undefined]]);
  });

  it("adds the findings of options.mcpToolList, without info", () => {
    const mcpToolList = vi.fn(() => [
      {
        code: "MCP0001",
        severity: "warn" as const,
        tool: "set_flag",
        message: "No title.",
        fix: "Add one.",
      },
      { code: "MCP0009", severity: "info" as const, message: "Fine.", fix: "None." },
    ]);
    const { problems } = checkInterfaces(registry, surfaces(), { mcpToolList });
    expect(mcpToolList).toHaveBeenCalledWith(tools);
    expect(problems).toEqual([
      {
        code: "MCP0001",
        severity: "warning",
        caller: "mcp",
        entry: "set_flag",
        why: "No title.",
        fix: "Add one.",
      },
    ]);
  });

  it("takes is-mcp-ok's checkMcpToolList", () => {
    const { problems } = checkInterfaces(registry, surfaces(), { mcpToolList: checkMcpToolList });
    expect(
      problems.every((problem) => problem.caller === "mcp" && /^MCP\d{4}$/.test(problem.code)),
    ).toBe(true);
  });
});

describe("checkBoundary", () => {
  const inputs = {
    "flags.set": { environment: "production", flag: "checkout", state: "off" },
    "notices.post": { text: "Hello" },
  };
  const denied: Omit<CallContext<App>, "caller"> = {
    app: createApp("viewer"),
    confirmedByPerson: true,
  };

  const honest = (caller: string): BoundaryAdapter<App> => ({
    name: caller,
    call: (probing, operation, input, ctx) => probing.call(operation, input, { ...ctx, caller }),
  });
  const bypassing: BoundaryAdapter<App> = {
    name: "shortcut",
    async call(probing, operation, input, ctx) {
      const op = probing.get(operation)!;
      const output = await op.run(
        input as never,
        {
          ...ctx,
          caller: "http",
          signal: new AbortController().signal,
          call: () => Promise.resolve(undefined),
        } as never,
      );
      return { ok: true, operation, changed: "yes", output, durationMs: 0 };
    },
  };

  it("passes adapters that call registry.call", async () => {
    const { problems } = await checkBoundary(registry, [honest("cli"), honest("http")], {
      denied,
      operations: inputs,
    });
    expect(problems).toEqual([]);
  });

  it("reports an adapter that runs handlers itself, for every write", async () => {
    const { problems } = await checkBoundary(registry, [honest("cli"), bypassing], {
      denied,
      operations: inputs,
    });
    expect(codes(problems)).toEqual([
      ["HANDLER_RAN", "shortcut", "flags.set"],
      ["HANDLER_RAN", "shortcut", "notices.post"],
      ["HANDLER_RAN", "shortcut", "cache.clear"],
      ["HANDLER_RAN", "shortcut", "keys.rotate"],
    ]);
  });

  it("withholds approval grants, and keeps probe calls from onCall", async () => {
    const onCall = vi.fn();
    const audited = createRegistry(operations, { ...registry.options, onCall });
    const operator = { app: createApp("operator") };
    const { problems } = await checkBoundary(audited, [honest("cli")], {
      denied: operator,
      operations: inputs,
    });
    expect(codes(problems)).toEqual([
      ["HANDLER_RAN", "cli", "notices.post"],
      ["HANDLER_RAN", "cli", "cache.clear"],
    ]);
    expect(operator.app.store.notices).toEqual([]);
    expect(onCall).not.toHaveBeenCalled();
  });

  it("leaves the registry as it is, so calls running meanwhile write for real", async () => {
    const before = { options: { ...registry.options }, operations: [...registry.operations] };
    const app = createApp("operator");
    const meanwhile: Result[] = [];
    // Each probe call is a moment another request could reach the same registry.
    const busy: BoundaryAdapter<App> = {
      name: "cli",
      async call(probing, operation, input, ctx) {
        meanwhile.push(
          await registry.call(
            "notices.post",
            { text: `during ${operation}` },
            { caller: "cli", app, user: { id: "u1" } },
          ),
        );
        return probing.call(operation, input, { ...ctx, caller: "cli" });
      },
    };
    await checkBoundary(registry, [busy], { denied, operations: inputs });
    expect(meanwhile.map((result) => result.ok && result.changed)).toEqual([
      "yes",
      "yes",
      "yes",
      "yes",
    ]);
    expect(app.store.notices).toHaveLength(4);
    expect(registry.options).toEqual(before.options);
    expect(registry.operations).toEqual(before.operations);
    expect(registry.operations.every((op, i) => op === before.operations[i])).toBe(true);
  });

  it("warns when an input never got past validation", async () => {
    const { problems } = await checkBoundary(registry, [honest("cli")], { denied });
    expect(codes(problems)).toEqual([
      ["NOT_REACHED", "cli", "flags.set"],
      ["NOT_REACHED", "cli", "notices.post"],
    ]);
  });
});
