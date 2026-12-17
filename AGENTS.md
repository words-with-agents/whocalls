# whocalls

whocalls keeps one list of operations and serves it to a CLI, an MCP server, an HTTP API and a typed client, with a check that fails when an interface is left out without a written reason. `design/design.md` is the contract: read it before changing behaviour, and change it in the same commit as the behaviour.

## Rules

- **No backwards compatibility.** When a format, flag, name or behaviour changes, delete the old one in the same change: no alias, fallback, migration or deprecation period.
- **No option that mirrors operations into MCP tools.** Every MCP tool is named on its operation. This is the reason the library exists; see rule 3 in the design.
- **Approval never travels in an operation's input.** No `confirm`, `approved` or `force` field that a model can set.
- Every adapter calls `registry.call`. An adapter that runs a handler directly bypasses `allow`, approval and read-only mode.
- Runtime dependencies: `readerly`, used only by `src/cli.ts`. The MCP protocol and the Standard Schema types are implemented here. Ask before adding one.
- `src/index.ts`, `src/mcp.ts`, `src/http.ts` and `src/client.ts` use the web platform only, so they run on Workers and in the browser. Node APIs belong in `src/cli.ts`, `src/bin.ts` and `src/vite.ts`.
- The package ships ESM only, built by `tsdown`. `isolatedDeclarations` is on, so an export needs an explicit type wherever declaration emit can't infer it.

## Easy to break

- A new subpath export needs four edits: `exports` in `package.json`, `subpaths` in `tsdown.config.ts`, `entry` in `knip.jsonc`, and a test in `test/dist.test.ts`, which needs `pnpm build` first.
- `isolatedDeclarations` covers `src` only. `test/tsconfig.json` turns it off, because the example exports a registry whose type only inference can write.
- `test/example/` is the feature flag example that every adapter test and the README share. A change there changes several tests.

## Quick checks

| Change                        | Command                               |
| ----------------------------- | ------------------------------------- |
| One module                    | `pnpm test run test/<module>.test.ts` |
| Lint and format changed files | `vp check --fix <files>`              |
| Lint, format and types        | `pnpm check`                          |
| Everything before a PR        | `pnpm ready`                          |

On Maxi's machines, run installs, builds and test suites through `fj <cmd>`, and one test file or a lint through `fj --light <cmd>`.

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- Commits and PR titles are conventional commits: `type(scope): summary`, lowercase after the colon.
- Follow [docs/STRUCTURE.md](docs/STRUCTURE.md) for the README sections, examples and length.
