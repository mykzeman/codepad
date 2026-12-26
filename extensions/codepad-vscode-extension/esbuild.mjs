import * as esbuild from "esbuild";
import { cpSync, rmSync } from "node:fs";

const options = {
  bundle: true,
  external: ["vscode"],
  platform: "node",
  format: "cjs",
  target: "node20",
  sourcemap: true,
  minify: false,
};

await esbuild.build({ ...options, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js" });
// Runs in its own process, so it needs its own bundle.
await esbuild.build({
  ...options,
  entryPoints: ["@codepad/kotlin-language-server/dist/main.js"],
  outfile: "dist/kotlinServer.js",
});

// The Kotlin server reads these, and "Go to Definition" opens them.
rmSync("dist/kotlin-stdlib", { recursive: true, force: true });
cpSync("../codepad-kotlin-language-server/stdlib", "dist/kotlin-stdlib", { recursive: true });

console.log("Build complete: dist/extension.js, dist/kotlinServer.js");
