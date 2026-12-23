#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createOut, failure, FailureError, resolveProfile } from "readerly";
import { formatMatrix } from "./matrix.ts";
import type { Registry } from "./registry.ts";

const HELP = `whocalls: prints the operation by caller matrix of a registry module.

Usage: whocalls <module> [--json]

<module> is a file that exports a registry as \`registry\` or as its default export.
Run \`checkInterfaces\` from \`whocalls/check\` in a test to fail on a missing interface.`;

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
 * Node's own error for a TypeScript module it cannot run, as a failure that says how to run it. Node
 * names no Node version or flag here, and a registry is often a `.ts` file next to the app.
 */
function typescriptFailure(error: unknown, file: string): FailureError | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  const compiled = "or point whocalls at the compiled .js module";
  if (error.code === "ERR_UNKNOWN_FILE_EXTENSION" && /"\.[cm]?ts"/.test(error.message)) {
    return new FailureError(
      failure(
        "config",
        `Node ${process.version} cannot run TypeScript, so it cannot load ${file}.`,
        {
          code: "WHOCALLS_NO_TYPESCRIPT",
          fix: `Use Node 22.18 or later with type stripping on (on 22.6 to 22.17, set NODE_OPTIONS=--experimental-strip-types), ${compiled}.`,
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
  const out = createOut({ tool: "whocalls", argv });
  try {
    // readerly keeps a bad `--format` or `--max-chars` until `end()`; reject it before importing `<module>`.
    resolveProfile({ tool: "whocalls", argv });
    const { positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean" },
        version: { type: "boolean" },
        json: { type: "boolean" },
        format: { type: "string" },
      },
    });
    if (values.version) {
      const { version } = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ) as { version: string };
      out.write(version);
      return out.end();
    }
    const [file, ...extra] = positionals;
    if (values.help || file === undefined) {
      out.write(HELP);
      return out.end();
    }
    if (extra.length > 0) throw usage("whocalls takes one module.", "Run `whocalls --help`.");

    const loaded: Record<string, unknown> = await import(pathToFileURL(resolve(file)).href).catch(
      (error: unknown) => {
        throw typescriptFailure(error, file) ?? error;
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
