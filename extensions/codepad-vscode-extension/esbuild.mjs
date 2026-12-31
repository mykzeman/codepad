import * as esbuild from "esbuild";
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const options = {
  bundle: true,
  external: ["vscode"],
  platform: "node",
  format: "cjs",
  target: "node20",
  sourcemap: true,
  minify: false,
  metafile: true,
};

const extension = await esbuild.build({ ...options, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js" });
// Runs in its own process, so it needs its own bundle.
const kotlinServer = await esbuild.build({
  ...options,
  entryPoints: ["@codepad/kotlin-language-server/dist/main.js"],
  outfile: "dist/kotlinServer.js",
});

// The Kotlin server reads these, and "Go to Definition" opens them.
rmSync("dist/kotlin-stdlib", { recursive: true, force: true });
cpSync("../codepad-kotlin-language-server/stdlib", "dist/kotlin-stdlib", { recursive: true });

// The libraries inside the two bundles, whose licences have to come with them.
const libraries = new Set(
  [extension, kotlinServer].flatMap(({ metafile }) =>
    Object.keys(metafile.inputs).flatMap((file) => file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/) ?? []),
  ),
);
const notices = [...libraries].sort().map((folder) => {
  const { name, version, license } = JSON.parse(readFileSync(`${folder}/package.json`, "utf8"));
  const file = readdirSync(folder).find((entry) => /^licen[sc]e/i.test(entry));
  if (!file) {
    throw new Error(`${name} has no licence file, so it can't be included.`);
  }
  return `${name} ${version} (${license})\n\n${readFileSync(`${folder}/${file}`, "utf8").trim()}\n`;
});
writeFileSync("dist/THIRD-PARTY-LICENSES.txt", notices.join(`\n${"-".repeat(40)}\n\n`));

console.log("Build complete: dist/extension.js, dist/kotlinServer.js");
