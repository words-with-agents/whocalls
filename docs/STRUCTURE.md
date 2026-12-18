# whocalls documentation

A tool maintainer wants one operation to run in the first hour. In the first week they need to expose it safely through several interfaces and catch omissions in tests.

Site total: at most 2,900 words of prose and tables

| Page        | Kind  | Title    | Budget | Table words | Holds                                                                                                |
| ----------- | ----- | -------- | -----: | ----------: | ---------------------------------------------------------------------------------------------------- |
| `README.md` | entry | whocalls |   2103 |         444 | Use “Call one operation” as the first working example. Follow it with the tasks and reference below. |

## Sections in reading order

The budget counts prose. The table column estimates the words in tables. Code and its output count separately. Start with one working example, show the result and link to the next tasks. Keep the requirements for each task beside its first step.

| Section                    | Kind        | Prose | Tables | Holds                                                                                                                                                                                                                                            |
| -------------------------- | ----------- | ----: | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| whocalls                   | entry       |    71 |      0 | One operation across interfaces, host authentication and mounting, Node 22.12+, ESM, 0.x risk and Readerly.                                                                                                                                      |
| Call one operation         | quick start |    88 |      0 | Standard Schema and JSON Schema, operation, registry, caller and context. Link to the registry and CLI.                                                                                                                                          |
| Define the flag operations | guide       |   138 |      0 | `registry.ts`, names, kinds, input, report and exclusions. Construction validates MCP declarations. Missing interfaces surface in the check.                                                                                                     |
| Inspect a call             | guide       |    90 |      0 | `calls.ts` before its exported values. Define Result, Failure and changed. Show `calls.alreadyOff` and `calls.missingFlag`. A throwing host hook can reject a direct call.                                                                       |
| Build a CLI                | guide       |   168 |      0 | `cli.ts`, `cli-host.ts`, executable, typed host flags, collisions and `cli.find` through a pipe.                                                                                                                                                 |
| Declare MCP tools          | guide       |   220 |      0 | `mcp.ts`, `declared.ts`, transports, catalog and explicit declarations per operation. `via` records coverage. The parent invokes `ctx.call`. Excluded tools yield `Unknown tool` over MCP. Direct calls can explain the exclusion.               |
| Serve HTTP requests        | guide       |   167 |      0 | `http.ts`, `output.ts`, manifest, caller trust, byte limits, output typing without validation. Distinguish origin 403 and same-origin form 415. JSON bodies fail on 204 and 205.                                                                 |
| Call from a UI             | guide       |   115 |      0 | `client.ts`, `ui/flags.ts`, caller header, abort and bad responses. The guard accepts a boolean `ok`. A headers callback can throw before fetch.                                                                                                 |
| Restrict writes            | guide       |   127 |      0 | `calls.readOnly`, list versus call, registry then operation `allow`, denied tools. A listed conditional write can fail for its input. Host policy decides what an absent user means.                                                             |
| Require approval           | guide       |   222 |      0 | `host.ts`, `calls.needsApproval`, `host.refused`, `host.off`. Single-use grants, confirmation, refusal, retry and agent limits. Keep proof outside input.                                                                                        |
| Call another process       | guide       |   173 |      0 | `remote.ts`, remote manifest and timeouts, user-bound expiring proof, server authority. Submitted and validated input hashes can differ after defaults or transforms.                                                                            |
| Check interface coverage   | guide       |   214 |      0 | `check.ts`, `missing.ts`, `boundary.ts`, `handwritten.ts`, `check.matrix`, `missing.problems`. Define surface and boundary. Generated tools can lack property descriptions. The binary prints a matrix, while `checkInterfaces` checks coverage. |
| Trace UI calls             | guide       |   180 |      0 | `scan.ts`, `vite-plugin.ts`, `usage.ts`, `scan.scan`, `usage.usage`. Distinguish static matching and observed usage. Lowercase false positives are possible. `toString()` misses the pattern.                                                    |
| CLI options                | reference   |    30 |    140 | Input precedence, group defaults, positionals, text, exit and timeout ranges. A handler can ignore an abort.                                                                                                                                     |
| Results and failures       | reference   |    95 |    161 | Change uncertainty and retry, handler errors, nine fixed rows, HTTP-only rejections separately. A failed report may follow a write.                                                                                                              |
| Check findings             | reference   |     2 |    143 | Code, severity, cause and remedy, including MCP and boundary probes.                                                                                                                                                                             |
| License                    | reference   |     3 |      0 | Keep `[MIT](LICENSE)`.                                                                                                                                                                                                                           |

Keep implementation details, internal type aliases and repeated descriptions of self-explanatory errors out of the guide. Keep the tested examples and every row of the public error table.
