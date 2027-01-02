#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createOut, failure, FailureError, readerFlags, resolveProfile } from "readerly";
import { formatMatrix } from "./matrix.ts";
import type { Registry } from "./registry.ts";

const HELP = `whocalls: prints the operation by caller matrix of a registry module.

Usage: whocalls <module> [--json]

<module> is a file that exports a registry as \`registry\` or as its default
export. Run \`checkInterfaces\` from \`whocalls/check\` in a test to fail on a
missing interface.`;

function isRegistry(value: unknown): value is Registry {
  return (
    typeof value === "object" &&
    value !== null &&
    "operations" in value &&
    Array.isArray(value.operations) &&
    "call" in value &&
    typeof value.call === "function"
  );
}

function usage(message: string, fix: string): FailureError {
  return new FailureError(failure("usage", message, { code: "WHOCALLS_USAGE", fix }));
}

/**
 * Node's own error for a module it cannot load, as a failure that says how to load it. Node names no
 * Node version, flag or install command here, and a registry is often a `.ts` file next to the app.
 */
function loadFailure(error: unknown, file: string): FailureError | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  // Node gives the same code to a missing file, which no install brings back.
  if (error.code === "ERR_MODULE_NOT_FOUND" && error.message.startsWith("Cannot find package ")) {
    return new FailureError(
      failure("config", error.message, {
        code: error.code,
        fix: "Install the project's dependencies.",
      }),
    );
  }
  const compiled = "or point whocalls at the compiled .js module";
  if (error.code === "ERR_UNKNOWN_FILE_EXTENSION" && /"\.[cm]?ts"/.test(error.message)) {
    const path = `${file.startsWith("-") ? "-- " : ""}'${file.replaceAll("'", "'\\''")}'`;
    return new FailureError(
      failure(
        "config",
        `Node ${process.version} cannot run TypeScript, so it cannot load ${file}.`,
        {
          code: "WHOCALLS_NO_TYPESCRIPT",
          fix: `Run \`NODE_OPTIONS=--experimental-strip-types npx whocalls ${path}\`, use Node 22.18 or later with type stripping on, ${compiled}.`,
        },
      ),
    );
  }
  if (error.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
    return new FailureError(
      failure("config", `${file} or a module it imports: ${error.message}.`, {
        code: "WHOCALLS_TYPESCRIPT_SYNTAX",
        fix: `Node only strips types. Replace enums, namespaces and parameter properties with plain code, set NODE_OPTIONS=--experimental-transform-types, ${compiled}.`,
      }),
    );
  }
  return undefined;
}

async function main(argv: string[]): Promise<number> {
  const { rest } = readerFlags(argv);
  const out = createOut({ tool: "whocalls", argv });
  try {
    // readerly keeps a bad `--format` or `--max-chars` until `end()`; reject it before importing `<module>`.
    resolveProfile({ tool: "whocalls", argv });
    let positionals: string[];
    let values: { help?: boolean; version?: boolean };
    try {
      ({ positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          help: { type: "boolean", short: "h" },
          version: { type: "boolean", short: "v" },
        },
      }));
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const short = raw.split(". To specify a positional argument")[0] ?? raw;
      throw usage(short.endsWith(".") ? short : `${short}.`, "Run `whocalls --help`.");
    }
    if (values.version) {
      const { version } = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ) as { version: string };
      process.stdout.write(`${version}\n`);
      return 0;
    }
    const [file, ...extra] = positionals;
    if (values.help) {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    if (file === undefined) {
      throw usage(
        "whocalls needs the module that exports your registry.",
        "Pass its path, such as `npx whocalls ./src/registry.ts`, or run `npx whocalls --help`.",
      );
    }
    if (extra.length > 0) throw usage("whocalls takes one module.", "Run `whocalls --help`.");

    if (!existsSync(file)) {
      throw usage(
        `${file} does not exist.`,
        "Pass the path of the module that exports your registry, such as `npx whocalls ./src/registry.ts`.",
      );
    }
    const loaded: Record<string, unknown> = await import(pathToFileURL(resolve(file)).href).catch(
      (error: unknown) => {
        throw loadFailure(error, file) ?? error;
      },
    );
    const registry = [loaded.registry, loaded.default].find(isRegistry);
    if (!registry) {
      throw usage(
        `${file} exports no registry.`,
        "Export the result of createRegistry as `registry` or as the default export.",
      );
    }
    out.set({ tool: registry.options.name, callers: registry.options.callers });
    out.write(formatMatrix(registry));
    return out.end();
  } catch (error) {
    return out.fail(error);
  }
}

process.exitCode = await main(process.argv.slice(2));
