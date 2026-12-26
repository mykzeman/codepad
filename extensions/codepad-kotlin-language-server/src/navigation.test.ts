import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { completionsAt } from "./completion";
import { FileModel } from "./fileModel";
import { definitionsAt, findSymbols, missingImportsAt, referencesAt } from "./navigation";
import { parseKotlin } from "./parser";
import { Project } from "./project";
import { readSourceFile, type FileOptions } from "./symbols";

type Files = Record<string, string>;

const load = (files: Files) => (project: Project, uri: string) => (files[uri] === undefined ? undefined : new FileModel(project, uri, files[uri]));

function projectOf(files: Files, options: FileOptions = {}, project = new Project(load(files))): Project {
  for (const [uri, source] of Object.entries(files)) {
    project.set(readSourceFile(uri, source, parseKotlin(source).file, options));
  }
  return project;
}

/** Splits files with one "|" between them into the files, and which one has the cursor and where. */
function atCursor(files: Files): { files: Files; uri: string; offset: number } {
  const uri = Object.keys(files).find((f) => files[f].includes("|"))!;
  const offset = files[uri].indexOf("|");
  return { files: { ...files, [uri]: files[uri].replace("|", "") }, uri, offset };
}

/** Lines of the found places, as `file:line`, with lines counted from 1. */
function places(files: Files, found: readonly { uri: string; start: number }[]): string[] {
  return found.map(({ uri, start }) => `${uri}:${files[uri].slice(0, start).split("\n").length}`);
}

function definitions(marked: Files): string[] {
  const { files, uri, offset } = atCursor(marked);
  return places(files, definitionsAt(new FileModel(projectOf(files), uri, files[uri]), offset));
}

function references(marked: Files): string[] {
  const { files, uri, offset } = atCursor(marked);
  return places(files, referencesAt(new FileModel(projectOf(files), uri, files[uri]), offset, true, Object.entries(files))).sort();
}

/** Definitions in one file. */
const defined = (source: string) => definitions({ a: source });

test("finds local names, minding scope and shadowing", () => {
  assert.deepEqual(defined("fun f(x: Int) {\n  val y = 1\n  if (y > 0) {\n    val y = 2\n    |y\n  }\n}"), ["a:4"]);
  assert.deepEqual(defined("fun f(x: Int) {\n  val x = |x\n}"), ["a:1"]);
  assert.deepEqual(defined("fun f() {\n  xs.map { (a, b) ->\n    |b }\n}"), ["a:2"]);
  assert.deepEqual(defined("fun f() {\n  for (i in xs)\n    |i\n}"), ["a:2"]);
  assert.deepEqual(defined("fun f() {\n  try { } catch (e: E) {\n    |e }\n}"), ["a:2"]);
  assert.deepEqual(defined("fun f() {\n  when (val v = g()) {\n    1 -> |v\n  }\n}"), ["a:2"]);
  assert.deepEqual(defined("fun f() {\n  do { val z = 1\n  } while (|z > 0)\n}"), ["a:2"]);
  assert.deepEqual(defined("fun f(a: Int) {\n  g(\"${|a}\")\n}"), ["a:1"]);
  assert.deepEqual(defined("fun <T> f(\n  a: |T) {}"), ["a:1"]);
});

test("constructor parameters are for initial values only", () => {
  assert.deepEqual(defined("val p = 1\nclass A(p: Int) {\n  val q = |p\n}"), ["a:2"]);
  assert.deepEqual(defined("val p = 1\nclass A(p: Int) {\n  fun q() = |p\n}"), ["a:1"]);
  assert.deepEqual(defined("class A(val p: Int) {\n  fun q() = |p\n}"), ["a:1"]);
});

test("finds names in other files, by package and import", () => {
  const files = { b: "package b\nclass X\nfun go() = 1", c: "package c\nclass X", d: "package d\nobject O {\n  val v = 1\n}" };
  assert.deepEqual(definitions({ ...files, a: "package b\nval x = |X()" }), ["b:2"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nimport c.X\nval x = |X()" }), ["c:2"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nimport c.*\nval x: |X" }), ["c:2"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nimport c.X as Y\nval x: |Y" }), ["c:2"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nval x: c.|X" }), ["c:2"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nimport c.|X" }), ["c:2"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nimport d.O.v\nval x = |v" }), ["d:3"]);
  assert.deepEqual(definitions({ ...files, a: "package a\nval x: |X" }), []);
  // Imported from a library we know nothing of, so it isn't the X next door.
  assert.deepEqual(definitions({ ...files, a: "package b\nimport unknown.X\nval x: |X" }), []);
  assert.deepEqual(definitions({ b: "private val hidden = 1", a: "val x = |hidden" }), []);
});

test("finds members where the type can be told", () => {
  const types = "open class Base { fun up() = 1 }\nclass A(val v: B) : Base() {\n  fun make() = B()\n  companion object {\n    val shared = 1 } }\nclass B {\n  val v = 2\n}\n";
  const member = (body: string) => definitions({ b: types, a: `fun f(a: A) { ${body} }` });
  assert.deepEqual(member("a.|v"), ["b:2"]);
  assert.deepEqual(member("a.v.|v"), ["b:7"]);
  assert.deepEqual(member("a.make().|v"), ["b:7"]);
  assert.deepEqual(member("a.|up()"), ["b:1"]);
  assert.deepEqual(member("A.|shared"), ["b:5"]);
  assert.deepEqual(member("val b = B(); b.|v"), ["b:7"]);
  assert.deepEqual(member("(x as B).|v"), ["b:7"]);
  assert.deepEqual(member("val b: B? = null; b!!.|v"), ["b:7"]);
  assert.deepEqual(member("a::|v"), ["b:2"]);
  // Could be either.
  assert.deepEqual(member("x.|v"), ["b:2", "b:7"]);
});

test("chooses overloads by the number of arguments", () => {
  const source = (call: string) => `fun g() {}\nfun g(a: Int) {}\nfun g(a: Int, b: Int = 1, c: Int = 2) {}\nfun f() { ${call} }`;
  assert.deepEqual(defined(source("|g()")), ["a:1"]);
  assert.deepEqual(defined(source("|g(1, 2)")), ["a:3"]);
  assert.deepEqual(defined(source("g(1, |c = 2)")), ["a:3"]);
});

test("a value that depends on itself doesn't loop", () => {
  assert.deepEqual(defined("val a = b\nval b = a\nfun f() = a.|c"), []);
  assert.deepEqual(defined("fun f() = g()\nfun g() = f()\nval x = f().|c"), []);
  assert.deepEqual(defined("open class A : B()\nopen class B : A()\nfun f(a: A) = a.|c"), []);
  assert.deepEqual(defined("class A : A.C() { companion object : A.C() { open class C } }\nfun f(a: A) = a.|c"), []);
});

test("finds references across files, but not to other things of the same name", () => {
  const files = {
    b: "package p\nclass Item(val name: String)\nclass Other(val name: String)",
    a: "package p\nfun f(i: Item, o: Other, name: Int) {\n  i.|name\n  o.name\n  name\n  Item(name = \"\")\n}",
    c: "package p\nfun g(i: Item) = i.name\nfun h() = unknown.name",
  };
  // The last can't be ruled out.
  assert.deepEqual(references(files), ["a:3", "a:6", "b:2", "c:2", "c:3"]);
});

test("references include overrides and renamed imports", () => {
  assert.deepEqual(
    references({
      a: "interface Shape {\n  fun |area(): Int\n}\nclass Square : Shape {\n  override fun area() = 1\n}\nclass Field {\n  fun area() = 1\n}",
      b: "fun f(s: Square, f: Field) {\n  s.area()\n  f.area()\n}",
    }),
    ["a:2", "a:5", "b:2"],
  );
  assert.deepEqual(references({ a: "package p\nclass |X", b: "import p.X as Y\nval y: Y" }), ["a:2", "b:1", "b:2"]);
});

test("a file can be replaced and removed", () => {
  const project = projectOf({ a: "class Old", b: "class Old" });
  projectOf({ a: "class New" }, {}, project);
  const names = () => findSymbols(project, "", 9).map((s) => `${s.file.uri}:${s.name}`).sort();
  assert.deepEqual(names(), ["a:New", "b:Old"]);
  project.delete("b");
  assert.deepEqual(names(), ["a:New"]);
  assert.deepEqual(definitions({ a: "val x: |Old" }), []);
});

test("workspace symbols match loosely, closest first", () => {
  const project = projectOf({ a: "class FileReader { fun file() {} }\nclass ProfileList\nclass Fold { val lie = 1 }" });
  assert.deepEqual(findSymbols(project, "file", 9).map((s) => s.name), ["file", "FileReader", "ProfileList"]);
  assert.deepEqual(findSymbols(project, "flrd", 9).map((s) => s.name), ["FileReader"]);
});

// --- With the standard library ---

const LIBRARY = path.join(__dirname, "../stdlib");
const library = Object.fromEntries(readdirSync(LIBRARY).filter((f) => f.endsWith(".kt")).map((f) => [`lib:${f}`, readFileSync(path.join(LIBRARY, f), "utf8")]));

test("the library's signatures are valid Kotlin", () => {
  for (const [name, source] of Object.entries(library)) {
    assert.deepEqual(parseKotlin(source).errors, [], name);
  }
});

const withLibrary = (files: Files = {}) => projectOf(files, {}, projectOf(library, { isLibrary: true }));

function complete(source: string, files: Files = {}) {
  const offset = source.indexOf("|");
  return completionsAt(source.replace("|", ""), offset, { project: withLibrary(files), uri: "main" });
}

test("a library function with overloads is one place", () => {
  const source = "fun f() = println(1)";
  assert.equal(definitionsAt(new FileModel(withLibrary(), "main", source), source.indexOf("println")).length, 1);
});

test("completes the standard library", () => {
  const labels = (source: string) => complete(source).map((c) => c.label);
  const has = (source: string, ...wanted: string[]) => {
    const found = labels(source);
    wanted.forEach((w) => assert.ok(found.includes(w), `${w} at ${source}`));
  };
  has("fun f(s: String) { s.| }", "length", "trim", "uppercase", "let", "toInt");
  has("fun f() { \"a\".| }", "length");
  has("fun f(l: List<Int>) { l.| }", "size", "map", "forEach", "joinToString");
  has("fun f() { val l = mutableListOf(1); l.| }", "add", "map");
  has("fun f() { val file = java.io.File(\"a\"); file.| }", "name", "exists", "readText");
  has("fun f() { | }", "buildString", "lazy", "System");
  has("import |", "kotlin", "java");
  has("import kotlin.math.|", "sqrt", "PI");
  assert.ok(!labels("fun f(l: List<Int>) { l.| }").includes("add"));
  assert.equal(complete("fun f() { | }").find((c) => c.label === "println")?.insertText, "println($1)$0");
});

test("completes other files, importing where needed", () => {
  const files = { b: "package p\nclass Near\nabstract class Shape { val sides = 1; private val hidden = 1 }", c: "package q\nclass Far(val x: Int)\nfun `odd name`() = 1" };
  const near = complete("package p\nfun f() { N| }", files).find((c) => c.label === "Near");
  assert.equal(near?.edits, undefined);
  const far = complete("package p\nfun f() { F| }", files).find((c) => c.label === "Far");
  assert.equal(far?.importedFrom, "q");
  assert.deepEqual(far?.edits, [{ offset: 9, text: "\n\nimport q.Far" }]);
  assert.equal(complete("package q\nfun f() { F| }", files).find((c) => c.label === "Far")?.edits, undefined);
  const inherited = complete("package p\nclass Square : Shape() { fun f() { | } }", files);
  assert.equal(inherited.find((c) => c.label === "sides")?.kind, "property");
  assert.ok(!inherited.some((c) => c.label === "hidden"));
});

test("imports go in order", () => {
  const edit = (before: string) => {
    const source = `${before}fun f() { s|qrt }`;
    const model = new FileModel(withLibrary(), "main", source.replace("|", ""));
    const [choice] = missingImportsAt(model, source.indexOf("|")).filter((c) => c.path === "kotlin.math.sqrt");
    const { offset, text } = choice.edit;
    return model.source.slice(0, offset) + text + model.source.slice(offset, before.length);
  };
  assert.equal(edit(""), "import kotlin.math.sqrt\n\n");
  assert.equal(edit("package a\n\n"), "package a\n\nimport kotlin.math.sqrt\n\n");
  assert.equal(edit("import a.B\nimport z.Z\n"), "import a.B\nimport kotlin.math.sqrt\nimport z.Z\n");
  assert.equal(edit("import a.B\r\n"), "import a.B\r\nimport kotlin.math.sqrt\r\n");
  assert.equal(edit("#!/usr/bin/env kotlin\n"), "#!/usr/bin/env kotlin\nimport kotlin.math.sqrt\n\n");
});

test("offers no import for a name that has a meaning", () => {
  const paths = (source: string) => missingImportsAt(new FileModel(withLibrary(), "main", source.replace("|", "")), source.indexOf("|")).map((c) => c.path);
  assert.deepEqual(paths("fun sqrt(x: Int) = x\nfun f() = |sqrt(1)"), []);
  assert.deepEqual(paths("fun f() = |println()"), []);
  assert.deepEqual(paths("fun f() = |nonsense()"), []);
  assert.deepEqual(paths("val x: |Random"), ["java.util.Random", "kotlin.random.Random"]);
  assert.deepEqual(paths("val x = |sqrt(1.0)"), ["kotlin.math.sqrt"]);
  assert.deepEqual(paths("fun f(d: Double) = d.|pow(2)"), ["kotlin.math.pow"]);
});

test("never throws on half-typed code", () => {
  const project = withLibrary();
  const source = 'import a.b\nclass A<T>(val b: Int) : B(), C by d { val <T> List<T>.e get() = "$b ${f { it.g }}"; object : X { } }\nenum class E { F { fun g() = h }; }';
  for (let i = 0; i <= source.length; i++) {
    for (const code of [source.slice(0, i), source.slice(i)]) {
      const model = new FileModel(project, "main", code);
      model.uses.forEach((u) => model.resolve(u));
    }
  }
});
