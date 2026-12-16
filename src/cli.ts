import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import {
  canPrompt,
  createOut,
  detect,
  failure,
  FailureError,
  processIo,
  readInput,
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
import { closest, commandOf, type Registry } from "./registry.ts";

export interface CliOptions<App> {
  /**
   * What every call runs with: the app, who is asking, and the permissions `allow` reads. The CLI
   * sets `caller` and `readOnly`, and `confirmedByPerson` only when a person answered its prompt.
   */
  context(): HostContext<App> | Promise<HostContext<App>>;
  /** The MCP server `mytool mcp` serves on stdio, when the registry serves `"mcp"`. */
  mcp?: { stdio(): Promise<void> };
  /** Streams, environment and clock. Tests pass fakes. */
  io?: Partial<Io>;
}

export interface Cli {
  /** Runs one invocation and returns its exit code. */
  run(argv: string[]): Promise<number>;
  /** One command per operation the CLI serves, for `checkInterfaces`. It ignores `allow` and read-only mode. */
  surface(): SurfaceEntry[];
}

type Scalar = "string" | "number" | "integer" | "boolean" | "json";

interface FlagSpec {
  property: string;
  flag: string;
  type: Scalar;
  many: boolean;
  choices?: unknown[];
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
const GLOBAL_STRINGS = ["input", "format", "max-chars"];
const RESERVED = new Set([...GLOBAL_BOOLEANS, ...GLOBAL_STRINGS, "color"]);

const GLOBAL_HELP: [string, string][] = [
  ["--help", "Show this help."],
  ["--version", "Print the version."],
  ["--json", "Print the result as JSON. This is also what a pipe gets."],
  ["--yes", "Approve in a script a person wrote. An agent's --yes is ignored."],
  ["--read-only", "Refuse every operation that changes something."],
  ["--input <json|@file|->", "Pass the whole input as JSON, from a file, or from stdin."],
];

const kebab = (property: string): string =>
  property.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

function scalarOf(schema: Record<string, unknown>): Scalar {
  const { type } = schema;
  return type === "string" || type === "number" || type === "integer" || type === "boolean"
    ? type
    : "json";
}

function flagSpecs(operation: Operation): FlagSpec[] {
  const schema = jsonSchemaOf(operation);
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties).map(([property, raw]): FlagSpec => {
    const prop = isRecord(raw) ? raw : {};
    const flag = kebab(property);
    if (RESERVED.has(flag)) {
      throw new OperationDefinitionError(
        operation.name,
        `the input property "${property}" would take the global flag --${flag}. Rename it.`,
      );
    }
    const items = prop.type === "array" && isRecord(prop.items) ? prop.items : undefined;
    const element = items ?? prop;
    const choices = Array.isArray(element.enum) ? element.enum : undefined;
    // An array of booleans has no flag form of its own: each repeat is a JSON value.
    const type = items
      ? scalarOf(items) === "boolean"
        ? "json"
        : scalarOf(items)
      : scalarOf(prop);
    return {
      property,
      flag,
      type,
      many: items !== undefined,
      ...(choices ? { choices } : {}),
      ...(typeof prop.description === "string" ? { description: prop.description } : {}),
      required: required.includes(property),
      ...("default" in prop ? { defaultValue: prop.default } : {}),
    };
  });
}

const placeholder = (spec: FlagSpec): string =>
  spec.choices ? spec.choices.map(String).join("|") : spec.type === "json" ? "json" : spec.type;

function usageError(message: string, fix?: string): FailureError {
  return new FailureError(
    failure("usage", message, { code: "WHOCALLS_USAGE", ...(fix ? { fix } : {}) }),
  );
}

function convert(spec: FlagSpec, raw: string): unknown {
  const flag = `--${spec.flag}`;
  if (spec.choices) {
    const match = spec.choices.find((choice) => String(choice) === raw);
    if (match === undefined)
      throw usageError(
        `${flag} ${raw} is not one of: ${spec.choices.map(String).join(", ")}.`,
        `Pass ${flag} with one of those.`,
      );
    return match;
  }
  if (spec.type === "number" || spec.type === "integer") {
    const value = Number(raw);
    if (
      raw.trim() === "" ||
      Number.isNaN(value) ||
      (spec.type === "integer" && !Number.isInteger(value))
    ) {
      throw usageError(
        `${flag} ${raw} is not ${spec.type === "integer" ? "an integer" : "a number"}.`,
      );
    }
    return value;
  }
  if (spec.type === "json") {
    try {
      return JSON.parse(raw);
    } catch {
      throw usageError(
        `${flag} needs JSON, and ${raw} is not.`,
        `Quote it, as in ${flag} '{"key": "value"}'.`,
      );
    }
  }
  return raw;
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

export function createCli<App>(registry: Registry<App>, options: CliOptions<App>): Cli {
  const tool = registry.options.name;
  const { version } = registry.options;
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

  /** Help for the commands under `prefix`, listing only the operations `listed` holds. */
  function rootHelp(prefix: string[], listed: ReadonlySet<string>): string {
    const lines = [
      `${tool} ${version}`,
      "",
      `Usage: ${[tool, ...prefix].join(" ")} <command> [flags]`,
    ];
    const groups = new Map<string, [string, string][]>();
    const add = (words: string[], summary: string) => {
      const group = words[0] ?? "";
      groups.set(group, [...(groups.get(group) ?? []), [words.join(" "), summary]]);
    };
    for (const command of commands) {
      if (
        listed.has(command.operation.name) &&
        prefix.every((word, i) => command.words[i] === word)
      ) {
        const { summary } = command.operation;
        add(command.words, command.operation.cli?.default ? `${summary} (default)` : summary);
      }
    }
    if (mcp && prefix.length === 0) add(["mcp"], "Serves the operations over MCP on stdio.");
    for (const [group, rows] of groups) lines.push("", `${group}:`, ...helpLine(rows));
    lines.push(
      "",
      "Flags:",
      ...helpLine(GLOBAL_HELP),
      "",
      `Run \`${tool} <command> --help\` for a command's flags.`,
    );
    return lines.join("\n");
  }

  function commandHelp(command: Command<App>): string {
    const { operation, flags } = command;
    const usage = flags
      .filter((spec) => spec.required)
      .map((spec) => `--${spec.flag} <${placeholder(spec)}>`);
    const rows = flags.map((spec): [string, string] => {
      const left =
        spec.type === "boolean" ? `--${spec.flag}` : `--${spec.flag} <${placeholder(spec)}>`;
      const notes = [
        spec.description,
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
      ...helpLine(GLOBAL_HELP),
    ].join("\n");
  }

  async function execute(
    argv: string[],
    out: Out<Record<string, unknown>>,
    io: Partial<Io>,
    words: string[],
  ): Promise<number> {
    const exact = commands.find((candidate) => candidate.words.join(" ") === words.join(" "));
    const command = exact ?? defaults.get(words.join(" "));
    const flagOptions: ParseArgsOptionsConfig = Object.fromEntries(
      (command?.flags ?? []).map((spec) => [
        spec.flag,
        { type: spec.type === "boolean" ? "boolean" : "string", multiple: spec.many },
      ]),
    );
    const parseOptions: ParseArgsOptionsConfig = {
      ...Object.fromEntries(GLOBAL_BOOLEANS.map((name) => [name, { type: "boolean" }])),
      ...Object.fromEntries(GLOBAL_STRINGS.map((name) => [name, { type: "string" }])),
      color: { type: "boolean" },
      ...flagOptions,
    };
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        allowNegative: true,
        options: parseOptions,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message.split(". To specify")[0]! : String(error);
      const unknown = /Unknown option '(--[^']+)'/.exec(message)?.[1];
      const known = [...Object.keys(flagOptions), ...GLOBAL_BOOLEANS, ...GLOBAL_STRINGS].map(
        (name) => `--${name}`,
      );
      throw usageError(
        `${message}.`,
        unknown ? `Did you mean ${closest(unknown, known)[0]}?` : undefined,
      );
    }
    const { values, positionals } = parsed;
    const readOnly = values["read-only"] === true;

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
      const listed = await hostStep("", async () => {
        const ctx = callContext(await options.context(), "cli", undefined);
        return await registry.list(readOnly ? { ...ctx, readOnly } : ctx);
      });
      if (listed instanceof HostFailure) return show(out, listed.result);
      out.write(rootHelp(words, new Set(listed.map((op) => op.name))));
      return out.end();
    }

    const { operation } = command;
    if (!exact && positionals.length > (operation.cli?.positional ?? []).length) {
      // A word after a group is more likely a mistyped command than an argument of its default.
      const asked = [...words, positionals[0]].join(" ");
      throw usageError(
        `${asked} is not a command.`,
        `Did you mean ${closest(asked, names).join(", ")}?`,
      );
    }
    const source = typeof values.input === "string" ? values.input : undefined;
    const input = (await readInput(source === "-" ? "@-" : source, io)) ?? {};
    const positional = operation.cli?.positional ?? [];
    if (positionals.length > positional.length) {
      throw usageError(
        `${words.join(" ")} takes ${positional.length === 0 ? "no positional arguments" : `${positional.length} positional argument${positional.length === 1 ? "" : "s"} (${positional.join(", ")})`}, and got ${positionals.length}.`,
        `Run \`${tool} ${words.join(" ")} --help\`.`,
      );
    }
    for (const [i, raw] of positionals.entries()) {
      const spec = command.flags.find((candidate) => candidate.property === positional[i]);
      if (spec) input[spec.property] = convert(spec, raw);
    }
    for (const spec of command.flags) {
      const value = values[spec.flag];
      if (value === undefined) continue;
      if (typeof value === "boolean") input[spec.property] = value;
      else if (Array.isArray(value))
        input[spec.property] = value.map((raw) => convert(spec, String(raw)));
      else input[spec.property] = convert(spec, value);
    }

    const host = await hostStep(operation.name, () => options.context());
    if (host instanceof HostFailure) return show(out, host.result);
    const base = callContext(host, "cli", undefined);
    const call = async (confirmedByPerson: boolean): Promise<Result> => {
      const result = await hostStep(operation.name, () =>
        registry.call(operation.name, input, {
          ...base,
          ...(readOnly ? { readOnly } : {}),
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
          message: `Run ${words.join(" ")}?`,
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
      return out.end({ summary: `${result.operation} in ${result.durationMs} ms` });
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

    async run(argv) {
      const io = { ...processIo(), ...options.io };
      // Command words lead the line: the longest run of them that names a command.
      const leading = argv.findIndex((arg) => arg.startsWith("-"));
      const lead = leading === -1 ? argv : argv.slice(0, leading);
      const length = Math.max(
        0,
        ...names
          .map((name) => name.split(" "))
          .filter((words) => words.every((word, i) => lead[i] === word))
          .map((words) => words.length),
      );
      const words = lead.slice(0, length);
      const args = argv.slice(length);
      const detection = detect({
        env: io.env,
        stdout: io.stdout,
        stderr: io.stderr,
        stdin: io.stdin,
      });
      const out = createOut<Record<string, unknown>>({
        tool,
        ...(words.length ? { command: words.join(" ") } : {}),
        version,
        // A pipe reads the Result as JSON; `--format` and `--json` still choose.
        argv: detection.reader === "pipe" ? [...args, "--json"] : args,
        io,
        detection,
        renderers: { json: jsonRenderer },
      });
      try {
        if (mcp && words.join(" ") === "mcp") {
          await mcp.stdio();
          return 0;
        }
        if (length === 0 && lead.length > 0) {
          const asked = lead.join(" ");
          const prefix = names.some((name) => name.startsWith(`${asked} `));
          if (!prefix)
            throw usageError(
              `${asked} is not a command.`,
              `Did you mean ${closest(asked, names).join(", ")}?`,
            );
        }
        return await execute(args, out, io, length === 0 ? lead : words);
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
