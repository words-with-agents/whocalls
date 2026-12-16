// ESM with types, one entry per subpath export, and publint on the result.
import { defineConfig, type UserConfig } from "tsdown";

const subpaths = ["mcp", "http", "client", "remote", "cli", "check", "vite", "bin"] as const;

const config: UserConfig = defineConfig({
  entry: {
    index: "src/index.ts",
    ...Object.fromEntries(subpaths.map((name) => [name, `src/${name}.ts`])),
  },
  format: ["esm"],
  fixedExtension: true,
  // isolatedDeclarations in tsconfig.json selects oxc's declaration emit.
  dts: true,
  clean: true,
  publint: true,
});

export default config;
