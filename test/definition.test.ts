import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, it } from "vite-plus/test";
import {
  createRegistry,
  defineOperation,
  OperationDefinitionError,
  type Operation,
  type RegistryOptions,
} from "../src/index.ts";

const operation = defineOperation();
const empty = toStandardJsonSchema(v.object({}));

function read(name: string, extra: Partial<Operation> = {}): Operation {
  return {
    ...operation({
      name,
      kind: "read",
      description: "Reads something.",
      input: empty,
      run: () => null,
      mcp: { tool: name.replace(/[.-]/g, "_"), title: name },
    }),
    ...extra,
  } as Operation;
}

function write(name: string, extra: Partial<Operation> = {}): Operation {
  return read(name, { kind: "write", report: () => "Wrote it.", ...extra });
}

const options: RegistryOptions = {
  name: "tool",
  version: "1.0.0",
  callers: ["cli", "mcp", "http"],
};

function definitionError(operations: Operation[], registryOptions: RegistryOptions = options) {
  try {
    createRegistry(operations, registryOptions);
  } catch (error) {
    expect(error).toBeInstanceOf(OperationDefinitionError);
    return error as OperationDefinitionError;
  }
  throw new Error("createRegistry did not throw");
}

describe("createRegistry", () => {
  it("accepts valid definitions", () => {
    expect(createRegistry([read("a.b"), write("a.c")], options).operations).toHaveLength(2);
  });

  it("accepts kebab-case segments", () => {
    const names = ["app-env.set", "mcp-connections.revoke", "queue.jobs-retry", "reports.list-all"];
    expect(
      createRegistry(
        names.map((name) => read(name)),
        options,
      ).operations,
    ).toHaveLength(4);
  });

  it.each([
    "flags",
    "Flags.set",
    "flags..set",
    "1flags.set",
    "flags.set.",
    "flags.-set",
    "flags.set-",
    "flags.set--all",
    "flags.1set",
    "app_env.set",
  ])("rejects the malformed name %s", (name) => {
    const error = definitionError([read(name, { mcp: { tool: "x_y", title: "x" } })]);
    expect(error.operation).toBe(name);
    expect(error.message).toMatch(/lowercase segments/);
  });

  it("rejects a duplicated name", () => {
    expect(
      definitionError([read("a.b"), read("a.b", { mcp: { tool: "other", title: "o" } })]).message,
    ).toBe("a.b: two operations have this name.");
  });

  it("rejects two operations that claim one MCP tool", () => {
    const error = definitionError([read("a.b"), read("a.c", { mcp: { tool: "a_b", title: "c" } })]);
    expect(error.operation).toBe("a.c");
    expect(error.message).toMatch(/already the tool of a\.b/);
  });

  it("rejects an MCP tool named like a catalog tool", () => {
    expect(
      definitionError([read("a.b", { mcp: { tool: "search_operations", title: "s" } })]).message,
    ).toMatch(/catalog tool name/);
  });

  it("rejects two operations that claim one CLI command", () => {
    const error = definitionError([read("a.b"), read("a.c", { cli: { command: ["a", "b"] } })]);
    expect(error.message).toMatch(/CLI command "a b" is already the command of a\.b/);
  });

  it("allows a command clash when the registry does not serve the CLI", () => {
    expect(() =>
      createRegistry([read("a.b"), read("a.c", { cli: { command: ["a", "b"] } })], {
        name: "tool",
        version: "1.0.0",
        callers: ["mcp"],
      }),
    ).not.toThrow();
  });

  it("rejects an empty description", () => {
    expect(definitionError([read("a.b", { description: "  " })]).message).toMatch(
      /description is empty/,
    );
  });

  it.each(["write", "destructive"] as const)("rejects a %s operation without report", (kind) => {
    expect(definitionError([read("a.b", { kind })]).message).toBe(
      `a.b: a ${kind} operation needs a report, the sentence people and models read after it runs. Add one, such as report: (output, input) => \`Set \${input.flag} to \${output.state}.\`.`,
    );
  });

  it("rejects an operation with neither mcp nor exclude.mcp", () => {
    expect(definitionError([read("a.b", { mcp: undefined })]).message).toMatch(
      /the registry serves MCP/,
    );
  });

  it("accepts an operation without mcp when the registry does not serve MCP", () => {
    expect(() =>
      createRegistry([read("a.b", { mcp: undefined })], {
        name: "tool",
        version: "1.0.0",
        callers: ["cli"],
      }),
    ).not.toThrow();
  });

  it("rejects an operation with both mcp and exclude.mcp", () => {
    expect(definitionError([read("a.b", { exclude: { mcp: "Not for models." } })]).message).toMatch(
      /both an `mcp` entry and `exclude.mcp`/,
    );
  });

  it("rejects an MCP tool name that is not snake case", () => {
    expect(
      definitionError([read("a.b", { mcp: { tool: "findFlags", title: "f" } })]).message,
    ).toMatch(/"findFlags" is not snake case/);
  });

  it("rejects mcp.via naming a missing operation", () => {
    expect(definitionError([write("a.b", { mcp: { via: "a.z" } })]).message).toMatch(
      /"a\.z", which is not an operation/,
    );
  });

  it("rejects mcp.via naming an operation that is not a tool", () => {
    const error = definitionError([
      read("a.b", { mcp: { catalog: true } }),
      read("a.c", { mcp: { via: "a.b" } }),
    ]);
    expect(error.operation).toBe("a.c");
    expect(error.message).toMatch(/a\.b, which is not an MCP tool/);
  });

  it("rejects mcp.via naming a weaker operation", () => {
    const error = definitionError([
      write("a.b"),
      write("a.c", { kind: "destructive", mcp: { via: "a.b" } }),
    ]);
    expect(error.message).toMatch(/a write operation, which cannot cover a destructive one/);
  });

  it("accepts mcp.via naming an operation as strong or stronger", () => {
    expect(() =>
      createRegistry([write("a.b"), read("a.c", { mcp: { via: "a.b" } })], options),
    ).not.toThrow();
  });

  it("rejects an empty exclude reason", () => {
    expect(definitionError([read("a.b", { exclude: { cli: " " } })]).message).toMatch(
      /exclude\.cli needs a reason/,
    );
  });

  it("rejects an exclude naming a caller that is neither built in nor served", () => {
    expect(definitionError([read("a.b", { exclude: { kiosk: "No screen." } })]).message).toMatch(
      /exclude names "kiosk", a caller the registry does not serve/,
    );
  });

  it("accepts an exclude for a built-in caller the registry does not serve", () => {
    // One operation list feeds a registry that serves MCP and one that serves only the CLI.
    const local = read("a.b", { mcp: undefined, exclude: { mcp: "Runs on the machine only." } });
    expect(() =>
      createRegistry([local], { name: "tool", version: "1.0.0", callers: ["cli"] }),
    ).not.toThrow();
  });

  it.each(["read", "destructive"] as const)("rejects additive on a %s operation", (kind) => {
    expect(definitionError([write("a.b", { kind, additive: true })]).message).toMatch(
      new RegExp(`additive applies to a write; a ${kind} operation`),
    );
  });

  it("rejects approval without the registry's approval.check", () => {
    expect(definitionError([write("a.b", { approval: "person" })]).message).toMatch(
      /approval\.check/,
    );
    expect(() =>
      createRegistry([write("a.b", { approval: "person" })], {
        ...options,
        approval: { check: () => false },
      }),
    ).not.toThrow();
  });

  it("rejects an input schema without Standard JSON Schema", () => {
    expect(
      definitionError([read("a.b", { input: v.object({}) as unknown as Operation["input"] })])
        .message,
    ).toMatch(/`~standard.jsonSchema`/);
  });

  it("rejects an input that is not a Standard Schema", () => {
    expect(definitionError([read("a.b", { input: {} as Operation["input"] })]).message).toMatch(
      /`~standard.validate`/,
    );
  });
});

describe("defineOperation", () => {
  it("defaults summary to the first sentence of the description", () => {
    const op = operation({
      name: "a.b",
      kind: "read",
      description: "Finds v1.2 flags. Use it first.",
      input: empty,
      run: () => null,
    });
    expect(op.summary).toBe("Finds v1.2 flags.");
    expect(operation({ ...op, summary: "Own summary." }).summary).toBe("Own summary.");
  });
});
