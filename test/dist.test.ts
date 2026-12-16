// Loads the built package by its own name, as a consumer would, so it needs `pnpm build` first.
import { describe, expect, it } from "vite-plus/test";

describe("dist", () => {
  it("exports the core", async () => {
    const core = await import("whocalls");
    expect(Object.keys(core).sort()).toEqual([
      "OperationDefinitionError",
      "OperationError",
      "createRegistry",
      "defineOperation",
      "formatMatrix",
      "unchanged",
    ]);
  });

  it("exports the check", async () => {
    const check = await import("whocalls/check");
    expect(Object.keys(check).sort()).toEqual([
      "checkBoundary",
      "checkInterfaces",
      "cliSurface",
      "httpSurface",
      "mcpSurface",
      "uiSurface",
    ]);
  });

  it.each(["whocalls/mcp", "whocalls/http", "whocalls/client", "whocalls/cli", "whocalls/vite"])(
    "loads %s",
    async (subpath) => {
      await expect(import(subpath)).resolves.toBeDefined();
    },
  );
});
