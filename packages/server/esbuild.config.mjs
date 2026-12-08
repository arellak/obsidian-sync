import { build } from "esbuild";

// Bundles the server and the admin CLI into self-contained files, so the
// runtime image needs nothing but Node.
await build({
  entryPoints: { index: "src/index.ts", cli: "src/cli.ts" },
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  sourcemap: true,
  // Optional native accelerators of the `ws` package; it works without them.
  external: ["bufferutil", "utf-8-validate"],
  logLevel: "info",
});
