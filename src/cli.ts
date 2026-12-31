import { resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import {
  canPrompt,
  createOut,
  detect,
  failure,
  FailureError,
  processIo,
  readInput,
  resolveProfile,
  type Io,
  type Out,
  type Renderer,
} from "readerly";
import {
  callContext,
  HostFailure,
  hostStep,
  isRecord,
  jsonSchemaOf,
  refusal,
  type HostContext,
} from "./adapter.ts";
import { cliSurface, type SurfaceEntry } from "./check.ts";
import {
  OperationDefinitionError,
  type Failure,
  type Operation,
  type Result,
} from "./operation.ts";
import { closest, commandOf, listRegistry, type Registry } from "./registry.ts";

/** A flag the host reads for every command, such as the address of the app to call. */
export type HostFlag =
  | {
      type: "string";
      description: string;
      /** The value's name in the help: `origin` shows `--url <origin>`. Defaults to `string`. */
      placeholder?: string;
    }
  | { type: "boolean"; description: string };

export type HostFlags = Record<string, HostFlag>;

/** The host flags a command line passed, typed by their definitions. */
export type HostFlagValues<Flags extends HostFlags> = {
  -readonly [Name in keyof Flags]?: Flags[Name] extends { type: "boolean" } ? boolean : string;
};

/** What `approvalMessage` gets to word the question a person answers. */
export interface ApprovalPrompt<App, Flags extends HostFlags> {
  operation: Operation<App>;
  /** The input as the command line gave it, before validation. */
  input: Record<string, unknown>;
  flags: HostFlagValues<Flags>;
  app: App;
}

export interface CliOptions<App, Flags extends HostFlags = Record<never, HostFlag>> {
  /**
   * Flags the host reads for every command, before or after the command words. When an input
   * property has the same flag, after the command words it is the input, so the host flag goes before.
   */
  flags?: Flags;
  /**
   * What every call runs with: the app, who is asking, and the permissions `allow` reads. The CLI
   * sets `caller` and `readOnly`, and `confirmedByPerson` only when a person answered its prompt.
   */
  context(flags: HostFlagValues<Flags>): HostContext<App> | Promise<HostContext<App>>;
  /** The question before a call a person must approve, such as one that names where it runs. Defaults to `Run <command>?`. */
  approvalMessage?(prompt: ApprovalPrompt<App, Flags>): string;
  /** A line per group for the help, such as `{ flags: "Turn features on and off." }`. */
  groups?: Record<string, string>;
  /** The directory a relative `--input @file` is read from. Defaults to the process's. */
  cwd?: string;
  /** The MCP server `mytool mcp` serves on stdio, when the registry serves `"mcp"`. */
  mcp?: { stdio(): Promise<void> };
  /** Streams, environment and clock. Tests pass fakes. */
  io?: Partial<Io>;
}

export interface Cli {
  /** Runs one invocation and returns its exit code. */
  run(argv: string[]): Promise<number>;
  /** True when `run` takes this command line as one of its commands or groups, for a host that has commands of its own. */
  matches(argv: string[]): boolean;
  /** One command per operation the CLI serves, for `checkInterfaces`. It ignores `allow` and read-only mode. */
  surface(): SurfaceEntry[];
}

type Scalar = "string" | "number" | "integer" | "boolean" | "json";

/** How a flag's text becomes a value. */
interface ValueShape {
  /** Tried in order. More than one only for a union of scalars without a string. */
  types: Scalar[];
  /** The word `null` passes null. */
  nullable: boolean;
  /** An array: the flag repeats, one value per repeat. */
  many: boolean;
  choices?: unknown[];
}

interface FlagSpec extends ValueShape {
  property: string;
  flag: string;
  description?: string;
  required: boolean;
  defaultValue?: unknown;
}

interface Command<App> {
  words: string[];
  operation: Operation<App>;
  flags: FlagSpec[];
}

// Flags the CLI or readerly reads for every command; an input property cannot reuse them.
const GLOBAL_BOOLEANS = [
  "help",
  "version",
  "json",
  "yes",
  "read-only",
  "full",
  "verbose",
  "quiet",
  "non-interactive",
  "no-input",
];
const GLOBAL_STRINGS = ["input", "timeout", "format", "max-chars"];
const RESERVED = new Set([...GLOBAL_BOOLEANS, ...GLOBAL_STRINGS, "color"]);

const GLOBAL_HELP: [string, string][] = [
  ["--help", "Show this help."],
  ["--version", "Print the version."],
  ["--json", "Print the result as JSON. This is also what a pipe gets."],
  ["--yes", "Approve in a script a person wrote. An agent's --yes is ignored."],
  ["--read-only", "Refuse every operation that changes something."],
  ["--input <json|@file|->", "Pass the whole input as JSON, from a file, or from stdin."],
  ["--timeout <ms>", "Stop the call after this many milliseconds."],
];

const kebab = (property: string): string =>
  property.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

const jsonShape: ValueShape = { types: ["json"], nullable: false, many: false };
const isScalar = (type: unknown): type is Scalar =>
  type === "string" || type === "number" || type === "integer" || type === "boolean";

function shapeOf(schema: unknown): ValueShape {
  if (!isRecord(schema)) return jsonShape;
  const { type } = schema;
  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : Array.isArray(type)
        ? type.map((each: unknown) => ({ ...schema, type: each }))
        : undefined;
  if (union) return unionOf(union.map(shapeOf));
  if (type === "null") return { types: [], nullable: true, many: false };
  if (type === "array") {
    const item = shapeOf(schema.items);
    // A list of lists, or of values that may be null, takes each repeat as JSON.
    return item.many || item.nullable ? { ...jsonShape, many: true } : { ...item, many: true };
  }
  const scalar = isScalar(type) ? type : "json";
  const choices = Array.isArray(schema.enum)
    ? schema.enum
    : "const" in schema
      ? [schema.const]
      : undefined;
  if (choices) {
    return {
      types: [scalar === "json" ? "string" : scalar],
      nullable: false,
      many: false,
      choices,
    };
  }
  return { types: [scalar], nullable: false, many: false };
}

/** One flag for several shapes. A string among scalars keeps the text, since any text is a string. */
function unionOf(parts: ValueShape[]): ValueShape {
  const nullable = parts.some((part) => part.nullable);
  const present = parts.filter((part) => part.types.length > 0);
  if (present.length <= 1) return { ...(present[0] ?? jsonShape), nullable };
  if (present.some((part) => part.many || part.types.includes("json"))) {
    return { ...jsonShape, nullable };
  }
  const types = [...new Set(present.flatMap((part) => part.types))];
  const choices = present.every((part) => part.choices)
    ? present.flatMap((part) => part.choices ?? [])
    : undefined;
  return {
    types: types.includes("string") && !choices ? ["string"] : types,
    nullable,
    many: false,
    ...(choices ? { choices } : {}),
  };
}

const sameShape = (a: ValueShape, b: ValueShape): boolean =>
  a.many === b.many && a.types.join() === b.types.join();

function addToGroup<T>(groups: Map<string, T[]>, key: string, value: T): void {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

function flagSpecs(operation: Operation): FlagSpec[] {
  const schema = jsonSchemaOf(operation);
  // An input that is one of several objects gets the flags of all of them.
  const union = schema.anyOf ?? schema.oneOf;
  const objects = Array.isArray(union) ? union.filter(isRecord) : [schema];
  const found = new Map<string, Record<string, unknown>[]>();
  for (const object of objects) {
    for (const [property, raw] of Object.entries(
      isRecord(object.properties) ? object.properties : {},
    )) {
      addToGroup(found, property, isRecord(raw) ? raw : {});
    }
  }
  return [...found].map(([property, props]): FlagSpec => {
    const flag = kebab(property);
    if (RESERVED.has(flag)) {
      throw new OperationDefinitionError(
        operation.name,
        `the input property "${property}" would take the global flag --${flag}. Rename it.`,
      );
    }
    const parts = props.map(shapeOf);
    // A property that is a different type in each shape has one flag form left: JSON.
    const shape = parts.every((part) => sameShape(part, parts[0]!)) ? unionOf(parts) : jsonShape;
    const description = props.find((prop) => typeof prop.description === "string")?.description;
    const withDefault = props.find((prop) => "default" in prop);
    return {
      property,
      flag,
      ...shape,
      ...(typeof description === "string" ? { description } : {}),
      required: objects.every(
        (object) => Array.isArray(object.required) && object.required.includes(property),
      ),
      ...(withDefault ? { defaultValue: withDefault.default } : {}),
    };
  });
}

/** A flag that takes no value: a plain boolean. */
const isSwitch = (spec: FlagSpec): boolean =>
  !spec.many && !spec.nullable && spec.types.join() === "boolean";

const placeholder = (spec: FlagSpec): string =>
  [...(spec.choices?.map(String) ?? spec.types), ...(spec.nullable ? ["null"] : [])].join("|");

function usageError(message: string, fix?: string): FailureError {
  return new FailureError(
    failure("usage", message, { code: "WHOCALLS_USAGE", ...(fix ? { fix } : {}) }),
  );
}

const NAMES: Record<Scalar, string> = {
  string: "text",
  number: "a number",
  integer: "an integer",
  boolean: "true or false",
  json: "JSON",
};

/** The value of `raw` as `type`, or `undefined` when it is not one. */
function valueAs(type: Scalar, raw: string): unknown {
  if (type === "string") return raw;
  if (type === "boolean") return raw === "true" ? true : raw === "false" ? false : undefined;
  if (type === "json") {
    try {
      return JSON.parse(raw);
    } catch {
      // Not JSON: the caller tries the next type or names them all.
      return undefined;
    }
  }
  const value = Number(raw);
  return raw.trim() === "" ||
    Number.isNaN(value) ||
    (type === "integer" && !Number.isInteger(value))
    ? undefined
    : value;
}

function convert(spec: FlagSpec, raw: string): unknown {
  const flag = `--${spec.flag}`;
  if (spec.nullable && raw === "null") return null;
  if (spec.choices) {
    const match = spec.choices.find((choice) => String(choice) === raw);
    if (match === undefined)
      throw usageError(
        `${flag} ${raw} is not one of: ${spec.choices.map(String).join(", ")}.`,
        `Pass ${flag} with one of those.`,
      );
    return match;
  }
  for (const type of spec.types) {
    const value = valueAs(type, raw);
    if (value !== undefined) return value;
  }
  throw usageError(
    `${flag} ${raw} is not ${spec.types.map((type) => NAMES[type]).join(" or ")}.`,
    spec.types.includes("json") ? `Quote it, as in ${flag} '{"key": "value"}'.` : undefined,
  );
}

function helpLine(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

// The `--json` document is the `Result`, so a script reads the same fields as an HTTP caller.
const jsonRenderer: Renderer<Record<string, unknown>> = {
  render(run) {
    const body =
      "operation" in run.result
        ? run.result
        : run.failure
          ? {
              ok: false,
              failure: {
                code: run.failure.error.code,
                why: run.failure.error.message,
                fix: run.failure.error.fix,
              },
            }
          : { ok: true, answer: run.answer };
    return { stdout: `${JSON.stringify(body, null, 2)}\n` };
  },
};

/** Parses flags with `parseArgs`, and answers a mistake with a usage error that names the nearest flag. */
function parseFlags(args: string[], options: ParseArgsOptionsConfig) {
  try {
    return parseArgs({ args, allowPositionals: true, allowNegative: true, options });
  } catch (error) {
    const message =
      error instanceof Error ? error.message.split(". To specify")[0]! : String(error);
    const unknown = /Unknown option '(--[^']+)'/.exec(message)?.[1];
    const known = Object.keys(options).map((name) => `--${name}`);
    throw usageError(
      `${message}.`,
      unknown ? `Did you mean ${closest(unknown, known)[0]}?` : undefined,
    );
  }
}

const flagOption = (flag: HostFlag) => ({ type: flag.type });

/** Milliseconds from `--timeout`: a whole number that `setTimeout` can wait for. */
function milliseconds(raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > 2_147_483_647) {
    throw usageError(
      `--timeout ${raw} is not a whole number of milliseconds from 1 to 2147483647.`,
      "Pass --timeout 60000 to wait a minute.",
    );
  }
  return value;
}

export function createCli<App, const Flags extends HostFlags = Record<never, HostFlag>>(
  registry: Registry<App>,
  options: CliOptions<App, Flags>,
): Cli {
  const tool = registry.options.name;
  const { version } = registry.options;
  const hostFlags: HostFlags = options.flags ?? {};
  for (const name of Object.keys(hostFlags)) {
    if (RESERVED.has(name)) {
      throw new OperationDefinitionError(
        undefined,
        `the host flag --${name} is a global flag of the CLI. Rename it.`,
      );
    }
  }
  const commands: Command<App>[] = registry.operations
    .filter((operation) => operation.exclude?.cli === undefined)
    .map((operation) => ({ words: commandOf(operation), operation, flags: flagSpecs(operation) }));
  for (const { operation, flags } of commands) {
    for (const property of operation.cli?.positional ?? []) {
      if (!flags.some((spec) => spec.property === property)) {
        throw new OperationDefinitionError(
          operation.name,
          `cli.positional names "${property}", which is not a property of its input.`,
        );
      }
    }
  }
  /** The group words `cli.default` runs a command for, such as `flags` for `flags list`. */
  const defaults = new Map<string, Command<App>>(
    commands
      .filter(({ operation }) => operation.cli?.default)
      .map((command) => [command.words.slice(0, -1).join(" "), command]),
  );
  const mcp = registry.options.callers.includes("mcp") ? options.mcp : undefined;
  const names = [
    ...commands.map(({ words }) => words.join(" ")),
    ...defaults.keys(),
    ...(mcp ? ["mcp"] : []),
  ];
  const isGroup = (words: string[]) =>
    words.length > 0 && names.some((name) => name.startsWith(`${words.join(" ")} `));
  /** Flags that may come before the command words, where no input flag can take their name. */
  const switches = new Set([
    ...GLOBAL_BOOLEANS,
    "color",
    ...Object.keys(hostFlags).filter((name) => hostFlags[name]?.type === "boolean"),
  ]);
  const globalStrings = new Set(GLOBAL_STRINGS);

  function commandLength(words: string[]) {
    return Math.max(
      0,
      ...names
        .map((name) => name.split(" "))
        .filter((command) => command.every((word, i) => words[i] === word))
        .map((command) => command.length),
    );
  }

  /**
   * Splits a command line into the command words, the host flags before their end, and the rest.
   * Before the end of the command words only host flags and global flags are read.
   */
  function split(argv: string[]) {
    const lead: number[] = [];
    const host: number[] = [];
    const global: number[] = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--") break;
      if (!arg.startsWith("-")) {
        lead.push(i);
        continue;
      }
      if (!arg.startsWith("--")) break;
      const name = arg.slice(2).split("=")[0]!;
      // `--no-input` is a switch of its own; any other `--no-` negates one.
      const bare = switches.has(name) ? name : name.replace(/^no-/, "");
      if (hostFlags[name]?.type === "string") {
        host.push(i);
        if (!arg.includes("=") && i + 1 < argv.length) host.push(++i);
      } else if (globalStrings.has(name)) {
        global.push(i);
        if (!arg.includes("=") && i + 1 < argv.length) global.push(++i);
      } else if (switches.has(bare)) {
        (Object.hasOwn(hostFlags, bare) ? host : global).push(i);
      } else break;
    }
    const words = lead.map((i) => argv[i]!);
    // The longest run of words that names a command, else every word, as a group or a mistake.
    const length = commandLength(words);
    const used = length > 0 ? length : words.length;
    const end = used > 0 ? lead[used - 1]! : -1;
    return {
      words: words.slice(0, used),
      known: length > 0 || isGroup(words),
      host: host.filter((i) => i < end).map((i) => argv[i]!),
      args: [...global.filter((i) => i < end).map((i) => argv[i]!), ...argv.slice(end + 1)],
    };
  }

  function hostRows(shadowed: ReadonlySet<string>, words: string[]): [string, string][] {
    return Object.entries(hostFlags).map(([name, flag]) => [
      flag.type === "boolean" ? `--${name}` : `--${name} <${flag.placeholder ?? "string"}>`,
      shadowed.has(name)
        ? `${flag.description} Put it before \`${words.join(" ")}\`: after it, --${name} is the input.`
        : flag.description,
    ]);
  }

  /** Help for the group `prefix`, or for the whole tool without one, with the operations `listed` holds. */
  function rootHelp(prefix: string[], listed: ReadonlySet<string>): string {
    const about = options.groups?.[prefix.join(" ")];
    const lines = [
      `${tool} ${version}`,
      "",
      `Usage: ${[tool, ...prefix].join(" ")} <command> [flags]`,
      ...(about ? ["", about] : []),
    ];
    // One-word commands that start no group share one table.
    const grouped = new Set(commands.filter((c) => c.words.length > 1).map((c) => c.words[0]));
    const groups = new Map<string, [string, string][]>();
    const add = (words: string[], summary: string) => {
      const group = grouped.has(words[0]) ? words[0]! : "";
      addToGroup(groups, group, [words.join(" "), summary]);
    };
    for (const command of commands) {
      if (listed.has(command.operation.name)) {
        const { summary } = command.operation;
        add(command.words, command.operation.cli?.default ? `${summary} (default)` : summary);
      }
    }
    if (mcp && prefix.length === 0) add(["mcp"], "Serves the operations over MCP on stdio.");
    for (const [group, rows] of groups) {
      const heading = group
        ? `${group}:${options.groups?.[group] ? ` ${options.groups[group]}` : ""}`
        : "Commands:";
      lines.push("", heading, ...helpLine(rows));
    }
    lines.push(
      "",
      "Flags:",
      ...helpLine([...GLOBAL_HELP, ...hostRows(new Set(), [])]),
      "",
      `Run \`${tool} <command> --help\` for a command's flags.`,
    );
    return lines.join("\n");
  }

  function commandHelp(command: Command<App>): string {
    const { operation, flags } = command;
    const positional = operation.cli?.positional ?? [];
    const required = (property: string) =>
      flags.find((spec) => spec.property === property)?.required === true;
    const usage = [
      ...positional.map((property) =>
        required(property) ? `<${kebab(property)}>` : `[${kebab(property)}]`,
      ),
      ...flags
        .filter((spec) => spec.required && !positional.includes(spec.property))
        .map((spec) => `--${spec.flag} <${placeholder(spec)}>`),
    ];
    const rows = flags.map((spec): [string, string] => {
      const left = isSwitch(spec) ? `--${spec.flag}` : `--${spec.flag} <${placeholder(spec)}>`;
      const notes = [
        spec.description,
        spec.nullable && spec.types.includes("string") ? "The word null passes null." : undefined,
        spec.many ? "Repeat the flag for several values." : undefined,
        spec.required ? "Required." : undefined,
        spec.defaultValue === undefined
          ? undefined
          : `Default: ${JSON.stringify(spec.defaultValue)}.`,
      ];
      return [left, notes.filter(Boolean).join(" ")];
    });
    const approval = operation.approval === undefined ? "" : " A person must approve it.";
    const long = operation.longRunning ? " It can take minutes." : "";
    const group = operation.cli?.default ? [command.words.slice(0, -1)] : [];
    const shadowed = new Set(flags.map((spec) => spec.flag));
    return [
      `${tool} ${command.words.join(" ")}: ${operation.summary}`,
      "",
      ...[command.words, ...group].map(
        (words, i) =>
          `${i === 0 ? "Usage:" : "      "} ${[tool, ...words, ...usage, "[flags]"].join(" ")}`,
      ),
      "",
      operation.description,
      "",
      `Kind: ${operation.kind}.${approval}${long}`,
      ...(rows.length ? ["", "Input flags:", ...helpLine(rows)] : []),
      "",
      "Flags:",
      ...helpLine([...GLOBAL_HELP, ...hostRows(shadowed, command.words)]),
    ].join("\n");
  }

  function mcpHelp(): string {
    return [
      `${tool} mcp: Serves the operations over MCP on stdio.`,
      "",
      `Usage: ${tool} mcp [flags]`,
      "",
      "Serves the operations over MCP on stdio.",
      "",
      "Flags:",
      ...helpLine([
        ["--help", "Show this help."],
        ["--version", "Print the version."],
      ]),
    ].join("\n");
  }

  async function execute(
    argv: string[],
    out: Out<Record<string, unknown>>,
    io: Partial<Io>,
    words: string[],
    early: Record<string, unknown>,
  ): Promise<number> {
    const exact = commands.find((candidate) => candidate.words.join(" ") === words.join(" "));
    const command = exact ?? defaults.get(words.join(" "));
    const inputFlags = command?.flags ?? [];
    // After the command words, an input flag wins over a host flag of the same name.
    const later = Object.keys(hostFlags).filter(
      (name) => !inputFlags.some((spec) => spec.flag === name),
    );
    const { values, positionals } = parseFlags(argv, {
      ...Object.fromEntries(GLOBAL_BOOLEANS.map((name) => [name, { type: "boolean" }])),
      ...Object.fromEntries(GLOBAL_STRINGS.map((name) => [name, { type: "string" }])),
      color: { type: "boolean" },
      ...Object.fromEntries(later.map((name) => [name, flagOption(hostFlags[name]!)])),
      ...Object.fromEntries(
        inputFlags.map((spec) => [
          spec.flag,
          { type: isSwitch(spec) ? "boolean" : "string", multiple: spec.many },
        ]),
      ),
    });
    // parseArgs typed each of these from the same definitions as `Flags`.
    const flags = {
      ...early,
      ...Object.fromEntries(
        later.flatMap((name) => (name in values ? [[name, values[name]]] : [])),
      ),
    } as HostFlagValues<Flags>;
    const readOnly = values["read-only"] === true;
    const timeoutMs = typeof values.timeout === "string" ? milliseconds(values.timeout) : undefined;

    if (values.version === true) {
      out.write(version);
      return out.end();
    }
    // `mytool flags --help` lists the group; the default command's own help is `flags list --help`.
    if (values.help === true || !command) {
      if (exact) {
        out.write(commandHelp(exact));
        return out.end();
      }
      // The help lists what this person may run, as tools/list and the manifest do.
      // Only the group's operations are checked: `allow` may look a permission up for each one.
      const shown = new Set(
        commands
          .filter((candidate) => words.every((word, i) => candidate.words[i] === word))
          .map((candidate) => candidate.operation.name),
      );
      const listed = await hostStep("", async () => {
        const ctx = callContext(await options.context(flags), "cli", undefined);
        return await listRegistry(registry, readOnly ? { ...ctx, readOnly } : ctx, (op) =>
          shown.has(op.name),
        );
      });
      if (listed instanceof HostFailure) return show(out, listed.result);
      out.write(rootHelp(words, new Set(listed.map((op) => op.name))));
      return out.end();
    }

    const { operation } = command;
    const positional = operation.cli?.positional ?? [];
    if (positionals.length > positional.length && isGroup(words)) {
      // A word after a group is more likely a mistyped command than an argument.
      const asked = [...words, positionals[0]].join(" ");
      throw usageError(
        `${asked} is not a command.`,
        `Did you mean ${closest(asked, names).join(", ")}?`,
      );
    }
    const source = typeof values.input === "string" ? values.input : undefined;
    const file =
      options.cwd && source?.startsWith("@") && source !== "@-"
        ? `@${resolve(options.cwd, source.slice(1))}`
        : source;
    const input = (await readInput(file === "-" ? "@-" : file, io)) ?? {};
    for (const spec of inputFlags) {
      const value = values[spec.flag];
      if (value === undefined) continue;
      if (typeof value === "boolean") input[spec.property] = value;
      else if (Array.isArray(value))
        input[spec.property] =
          spec.nullable && value.length === 1 && value[0] === "null"
            ? null
            : value.map((raw) => convert({ ...spec, nullable: false }, String(raw)));
      else input[spec.property] = convert(spec, value);
    }
    // Words fill the positionals no flag gave: the required ones, then optional ones in order.
    const open = positional.filter((property) => !Object.hasOwn(input, property));
    if (positionals.length > open.length) {
      throw usageError(
        `${words.join(" ")} takes ${open.length === 0 ? "no positional arguments" : `${open.length} positional argument${open.length === 1 ? "" : "s"} (${open.join(", ")})`}, and got ${positionals.length}.`,
        `Run \`${tool} ${words.join(" ")} --help\`.`,
      );
    }
    const specOf = (property: string) => inputFlags.find((spec) => spec.property === property)!;
    const needed = open.filter((property) => specOf(property).required).length;
    let optional = positionals.length - needed;
    const filled = open.filter((property) => specOf(property).required || optional-- > 0);
    for (const [i, raw] of positionals.entries()) {
      const spec = specOf(filled[i]!);
      input[spec.property] = convert(spec, raw);
    }

    const host = await hostStep(operation.name, () => options.context(flags));
    if (host instanceof HostFailure) return show(out, host.result);
    const base = callContext(host, "cli", undefined);
    const call = async (confirmedByPerson: boolean): Promise<Result> => {
      const result = await hostStep(operation.name, () =>
        registry.call(operation.name, input, {
          ...base,
          ...(readOnly ? { readOnly } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          ...(confirmedByPerson ? { confirmedByPerson } : {}),
        }),
      );
      return result instanceof HostFailure ? result.result : result;
    };

    // `--yes` means a person wrote the script. An agent reader never gets to approve for itself.
    const { detection } = out.profile;
    const interactive =
      out.profile.interactive && out.profile.format === "text" && canPrompt(detection);
    const approved = (): Promise<boolean> | boolean => {
      // Namespaced, so no input property of an operation shares the prompt's name.
      if (interactive)
        return out.confirm({
          name: "whocalls-approval",
          message:
            options.approvalMessage?.({ operation, input, flags, app: base.app }) ??
            `Run ${words.join(" ")}?`,
          default: false,
        });
      return values.yes === true && detection.reader !== "agent";
    };
    const refused = (failure: Failure): Failure => ({
      ...failure,
      code: "WHOCALLS_APPROVAL_REQUIRED",
      fix: interactive
        ? "Run it again and answer y at the prompt."
        : `Run it in a terminal where a person can approve it, or pass --yes in a script a person wrote.${failure.approvalUrl ? ` Or approve it at ${failure.approvalUrl}.` : ""}`,
    });

    let result: Result;
    let confirmed = false;
    if (operation.kind === "destructive" && !readOnly) {
      // A dry run writes nothing and invalid input runs nothing, so neither needs a question; the
      // call below reports the issues. The adapter asks the schema here, never the permissions.
      const checked = await operation.input["~standard"].validate(input);
      const ask = !checked.issues && operation.readOnlyWhen?.(checked.value) !== true;
      if (ask) {
        confirmed = await approved();
        if (!confirmed) {
          return show(
            out,
            refusal(
              operation.name,
              refused({
                code: "",
                why: `${operation.name} is destructive and nobody approved it, so it did not run.`,
              }),
            ),
          );
        }
      }
    }
    // A line on stderr after two seconds, so a person knows the wait is expected; text only.
    const waiting = operation.longRunning
      ? out.progress(`${words.join(" ")} can take minutes`)
      : undefined;
    try {
      result = await call(confirmed);
    } finally {
      waiting?.stop();
    }
    // Only a call that changed nothing runs again: a write that reached an approval through
    // ctx.call has done its own work, and a second call would do it twice.
    if (
      !result.ok &&
      result.failure.code === "WHOCALLS_APPROVAL_REQUIRED" &&
      result.changed === "no" &&
      !confirmed
    ) {
      result = (await approved())
        ? await call(true)
        : { ...result, failure: refused(result.failure) };
    }
    return show(out, result);
  }

  function show(out: Out<Record<string, unknown>>, result: Result): number {
    out.set(result);
    if (result.ok) {
      const operation = registry.get(result.operation);
      const text =
        operation?.cli?.format?.(result.output) ??
        result.message ??
        (result.output === undefined ? "Done." : JSON.stringify(result.output, null, 2));
      out.write(operation?.kind === "read" ? text : `${text}\nchanged: ${result.changed}`);
      const code = out.end({ summary: `${result.operation} in ${result.durationMs} ms` });
      return operation?.cli?.exitCode?.(result.output) ?? code;
    }
    const { failure: problem } = result;
    if (result.changed === "unknown")
      out.warn("It may have changed something before it failed. Check before you run it again.");
    const kind = problem.code === "WHOCALLS_INVALID_INPUT" ? "usage" : "runtime";
    // The registry's fix points at `issues`, which the CLI shows in the message instead.
    const fix = kind === "usage" ? "Correct the flags named above and run it again." : problem.fix;
    return out.fail(
      new FailureError(
        failure(kind, problem.why, {
          code: problem.code,
          ...(fix ? { fix } : {}),
          ...(problem.docs ? { docs: problem.docs } : {}),
        }),
      ),
    );
  }

  return {
    surface: () =>
      cliSurface([
        ...commands.map(({ words, operation }) => ({ command: words, operation: operation.name })),
        ...[...defaults].map(([group, { operation }]) => ({
          command: group.split(" "),
          operation: operation.name,
        })),
      ]),

    matches: (argv) => split(argv).known,

    async run(argv) {
      const io = { ...processIo(), ...options.io };
      const { words, known, host, args } = split(argv);
      const detection = detect({
        env: io.env,
        stdout: io.stdout,
        stderr: io.stderr,
        stdin: io.stdin,
      });
      // A pipe reads the Result as JSON; `--format` and `--json` still choose.
      const outArgv = detection.reader === "pipe" ? ["--json", ...args] : args;
      const out = createOut<Record<string, unknown>>({
        tool,
        ...(known ? { command: words.join(" ") } : {}),
        version,
        argv: outArgv,
        io,
        detection,
        renderers: { json: jsonRenderer },
      });
      try {
        // readerly keeps a bad `--format` or `--max-chars` until `end()`; reject it before running a handler or stdio.
        resolveProfile({ tool, argv: outArgv, detection, env: io.env });
        if (mcp && words.join(" ") === "mcp") {
          const { values, positionals } = parseFlags(args, {
            help: { type: "boolean" },
            version: { type: "boolean" },
            json: { type: "boolean" },
            format: { type: "string" },
            color: { type: "boolean" },
            quiet: { type: "boolean" },
            verbose: { type: "boolean" },
            "non-interactive": { type: "boolean" },
            "no-input": { type: "boolean" },
          });
          if (values.version === true) {
            out.write(version);
            return out.end();
          }
          if (values.help === true) {
            out.write(mcpHelp());
            return out.end();
          }
          if (positionals.length > 0) {
            throw usageError(
              `mcp takes no positional arguments, and got ${positionals.length}.`,
              `Run \`${tool} mcp --help\`.`,
            );
          }
          await mcp.stdio();
          return 0;
        }
        if (words.length > 0 && !known) {
          const asked = words.join(" ");
          // In a shell `flags find` is the program and `find`, when the command is `flags find`.
          const restored = [tool, ...words];
          const length = commandLength(restored);
          throw usageError(
            `${asked} is not a command.`,
            length > 1
              ? `Run \`${tool} ${restored.slice(0, length).join(" ")}\`.`
              : `Did you mean ${closest(asked, names).join(", ")}?`,
          );
        }
        const early = parseFlags(
          host,
          Object.fromEntries(
            Object.entries(hostFlags).map(([name, flag]) => [name, flagOption(flag)]),
          ),
        ).values;
        return await execute(args, out, io, words, early);
      } catch (error) {
        if (error instanceof FailureError) return out.fail(error);
        // Anything else is the host's, such as a throwing `cli.format`, and its message may hold a secret.
        return out.fail(
          new FailureError(
            failure("runtime", `${tool} failed unexpectedly: code of its host threw.`, {
              code: "WHOCALLS_HOST_FAILED",
              fix: "This is a bug in the host, not in the command. Check what it changed before running it again.",
            }),
          ),
        );
      }
    },
  };
}
