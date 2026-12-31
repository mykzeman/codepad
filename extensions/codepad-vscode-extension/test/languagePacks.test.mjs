import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/languagePacks.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const { enginesOf, packsInUse, readLanguagePacks, withLanguagePacks } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const extension = (name) => ({
  id: `codepad.${name}`,
  extensionPath: fileURLToPath(new URL(`../../${name}`, import.meta.url)),
  packageJSON: readJson(`../../${name}/package.json`),
});
const unreal = extension("codepad-unreal");
const engines = [unreal, extension("codepad-unity"), extension("codepad-godot")];
const readFile = (folder, path) => readFileSync(join(folder, path), "utf8");
const cpp = readJson("../../codepad-rules/cpp.json");
const csharp = readJson("../../codepad-rules/csharp.json");

test("the Unreal extension adds its symbols, types and headers to C++", () => {
  const [pack] = readLanguagePacks([unreal], readFile);
  const merged = withLanguagePacks(cpp, [pack]);

  assert.equal(merged.blocks, cpp.blocks, "its blocks have a tab of their own");
  assert.ok(merged.symbolKinds.find((kind) => kind.id === "variable").types.includes("FVector"));
  assert.equal(merged.symbolKinds.find((kind) => kind.id === "unreal-class").group, "Unreal");
  assert.equal(merged.symbolKinds.find((kind) => kind.id === "class").group, undefined);
  assert.ok(merged.imports.stdlib.some(({ path }) => path === "CoreMinimal.h"));

  const ids = merged.symbolKinds.map((kind) => kind.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("each engine is one choice, whatever number of languages it has", () => {
  assert.deepEqual(enginesOf(readLanguagePacks(engines, readFile)), [
    { name: "Godot", languageIds: ["gdscript", "csharp"] },
    { name: "Unity", languageIds: ["csharp"] },
    { name: "Unreal", languageIds: ["cpp"] },
  ]);
});

test("only the engines that the user turned on are used", () => {
  const packs = readLanguagePacks(engines, readFile);
  const ids = (names) => packsInUse(packs, names).map(({ id }) => id);
  assert.deepEqual(ids([]), []);
  assert.deepEqual(ids(["Unity"]), ["unity"]);
  assert.deepEqual(ids(["Godot", "Unreal", "Gone"]), ["unreal", "godot", "godot-csharp"]);
  assert.doesNotMatch(JSON.stringify(withLanguagePacks(csharp, packsInUse(packs, []))), /unity|godot|Vector3"/i);
});

test("two engines for one language can be on together", () => {
  const merged = withLanguagePacks(csharp, readLanguagePacks(engines, readFile));
  const { types } = merged.symbolKinds.find((kind) => kind.id === "variable");
  assert.ok(types.includes("GameObject") && types.includes("Node2D"));
  assert.equal(new Set(types).size, types.length);
  const kinds = merged.symbolKinds.map((kind) => kind.id);
  assert.equal(new Set(kinds).size, kinds.length);
  const paths = merged.imports.stdlib.map(({ path }) => path);
  assert.ok(paths.includes("UnityEngine") && paths.includes("Godot"));
});

test("other languages, and C++ without the extension, have no Unreal in them", () => {
  const packs = readLanguagePacks([unreal], readFile);
  const java = readJson("../../codepad-rules/java.json");
  assert.deepEqual(withLanguagePacks(java, packs), java);
  assert.doesNotMatch(JSON.stringify(withLanguagePacks(cpp, [])), /unreal|FString|AActor/i);
});

test("a broken pack doesn't stop the others", (t) => {
  t.mock.method(console, "error", () => {});
  const broken = { id: "a.b", extensionPath: "/none", packageJSON: { contributes: { codepadPacks: [{ path: "./x.json" }] } } };
  const plain = { id: "c.d", extensionPath: "/none", packageJSON: {} };
  assert.deepEqual(readLanguagePacks([broken, plain, unreal], readFile).map(({ id }) => id), ["unreal"]);
});
