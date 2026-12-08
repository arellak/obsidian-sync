import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The real `obsidian` package only contains type definitions; the app
      // provides the implementation at runtime. Tests use a small stand-in.
      obsidian: fileURLToPath(new URL("./test/fake-obsidian.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
