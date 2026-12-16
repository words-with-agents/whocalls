import { defineConfig, type UserConfig } from "vite-plus";

const config: UserConfig = defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
  staged: {
    "*": "vp check --fix",
  },
  // The UI fixtures are scanner input, odd line breaks included.
  fmt: { ignorePatterns: ["**/dist/**", "design/**", "test/fixtures/**"] },
  lint: {
    ignorePatterns: ["**/dist/**"],
    options: { typeAware: true, typeCheck: false },
    overrides: [
      {
        files: ["src/**"],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-condition": "error",
          "typescript/no-unnecessary-type-assertion": "error",
        },
      },
    ],
  },
});

export default config;
