import * as esbuild from "esbuild";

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

console.log("Build complete: dist/extension.js, dist/kotlinServer.js");
