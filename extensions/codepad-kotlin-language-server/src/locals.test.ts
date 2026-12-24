import test from "node:test";
import assert from "node:assert/strict";
import { localsInScope } from "./locals";

/** Names in scope at the "|" in the source, nearest first. */
function at(marked: string): string[] {
  return full(marked).map((l) => l.name);
}

function full(marked: string) {
  const offset = marked.indexOf("|");
  return localsInScope(marked.slice(0, offset) + marked.slice(offset + 1), offset);
}

test("parameters and variables, with kinds and types, nearest first", () => {
  assert.deepEqual(full("fun f(a: Int, b: List<String> = x) {\n  val c: Long = 1\n  var d = 2\n  |\n}"), [
    { name: "d", kind: "variable", detail: undefined },
    { name: "c", kind: "variable", detail: ": Long" },
    { name: "b", kind: "parameter", detail: ": List<String>" },
    { name: "a", kind: "parameter", detail: ": Int" },
  ]);
});

test("a variable isn't visible before or inside its own declaration", () => {
  assert.deepEqual(at("fun f() {\n  |\n  val a = 1\n}"), []);
  assert.deepEqual(at("fun f() {\n  val a = |\n}"), []);
  assert.deepEqual(at("fun f() {\n  val z = 1\n  val a = z + |\n}"), ["z"]);
  assert.deepEqual(at("fun f() { val a = 1; | }"), ["a"]);
});

test("names end with their function or block", () => {
  assert.deepEqual(at("fun f(a: Int) { val b = 1 }\n|\nfun g() {}"), []);
  assert.deepEqual(at("fun f(a: Int) { val b = 1 }\nfun g(c: Int) { | }"), ["c"]);
  assert.deepEqual(at("fun f() { if (x) { val a = 1 } else { val b = 1; | } }"), ["b"]);
  assert.deepEqual(at("fun f() { if (x) { val a = 1 }; | }"), []);
});

test("shadowed names are listed once, as the nearest", () => {
  assert.deepEqual(full("fun f(a: Int) { run { val a = 1; | } }"), [{ name: "a", kind: "variable", detail: undefined }]);
});

test("expression bodies, including ones not typed yet", () => {
  assert.deepEqual(at("fun f(a: Int) = a + |\nfun g() {}"), ["a"]);
  assert.deepEqual(at("fun f(a: Int) = |"), ["a"]);
  assert.deepEqual(at('fun f(a: Int) =\n  @Suppress("x")\n  g(|)'), ["a"]);
  assert.deepEqual(at("fun f(a: Int) =\n  |\n\nfun g() {}"), ["a"]);
  assert.deepEqual(at("fun f(a: Int) = a\n|\nfun g() {}"), []);
  assert.deepEqual(at("fun f(a: Int, b: Int = |) {}"), ["a"]);
});

test("lambda parameters", () => {
  assert.deepEqual(at("val x = xs.map { a, (b, _): Pair<Int, Int>, c: (Int) -> Unit -> | }"), ["a", "b", "c"]);
  assert.deepEqual(at("val x = xs.map { a -> a }.also { | }"), []);
  assert.deepEqual(at("fun f() { foo(bar, { a -> | }) }"), ["a"]);
});

test("loops, catch and when", () => {
  assert.deepEqual(at("fun f() { for (i: Int in 0..3) { | } }"), ["i"]);
  assert.deepEqual(at("fun f() { for ((k, v) in map) println(|) }"), ["k", "v"]);
  assert.deepEqual(at("fun f() { for (i in |) { } }"), []);
  assert.deepEqual(at("fun f() { for (i in xs) {}\n | }"), []);
  assert.deepEqual(at("fun f() { try { val a = 1 } catch (e: Exception) { | } }"), ["e"]);
  assert.deepEqual(at("fun f() { when (val r = g()) { is A -> | } }"), ["r"]);
  assert.deepEqual(at("fun f() { when (val r = g()) { else -> 1 }\n | }"), []);
  assert.deepEqual(at("fun f() { when (x) { a -> | } }"), []);
});

test("a do block's variables reach its condition", () => {
  assert.deepEqual(at("fun f() { do { val a = 1 } while (a < |) }"), ["a"]);
  assert.deepEqual(at("fun f() { do { val a = 1 } while (a < 2)\n | }"), []);
});

test("names that are also modifiers", () => {
  assert.deepEqual(at("fun f(value: Int, vararg data: Int) { for (open in data) { run { inner -> | } } }"), ["inner", "open", "data", "value"]);
});

test("local functions, classes and destructuring", () => {
  assert.deepEqual(at("fun f() {\n  val (a, _) = p\n  fun g(x: Int) = x\n  class C\n  |\n}"), ["C", "g", "a"]);
  assert.deepEqual(at("fun f(a: Int) { fun g(b: Int) { | } }"), ["b", "g", "a"]);
});

test("members are left to parseDeclarations, except in anonymous objects", () => {
  assert.deepEqual(at("class A(val p: Int) { val q = 1; fun f() { | } }"), []);
  assert.deepEqual(at("fun f(a: Int) { x = object : B { val c = 1\n fun g() { | } } }").sort(), ["a", "c", "g"]);
  assert.deepEqual(at("enum class E { A { override val x = 1\n fun f() { | } }, B }"), []);
});

test("plain constructor parameters reach initializers but not methods", () => {
  const body = (where: string) => `class A(p: Int, val q: Int) : B(p) { ${where} }`;
  assert.deepEqual(at(body("val x = |")), ["p"]);
  assert.deepEqual(at(body("init { | }")), ["p"]);
  assert.deepEqual(at(body("val x = object : C { fun f() { | } }")).includes("p"), true);
  assert.deepEqual(at(body("fun f() { | }")), []);
  assert.deepEqual(at(body("val x: Int get() { | }")), []);
  assert.deepEqual(at(body("companion object { val y = | }")), []);
  assert.deepEqual(at("class A(p: Int) : B(|)"), ["p"]);
});

test("setters and secondary constructors", () => {
  assert.deepEqual(at("class A { var x = 1\n set(value) { | } }"), ["value"]);
  assert.deepEqual(at("class A { constructor(a: Int) : this(|) { } }"), ["a"]);
  assert.deepEqual(at("class A { constructor(a: Int) : this() { | } }"), ["a"]);
});

test("half-typed code keeps the names before it", () => {
  for (const broken of ["foo(", "val x = foo(a, ", 'println("${', "if (a", "for (i in ", "a.", "listOf<"]) {
    const names = at(`fun f(a: Int) {\n  val b = 1\n  ${broken}|\n}\nfun g(z: Int) {}`);
    assert.ok(names.includes("a") && names.includes("b") && !names.includes("z"), `${broken}: ${names}`);
  }
  assert.deepEqual(at("fun f(a: Int) {\n  val b = 1\n  |"), ["b", "a"]);
});

test("every prefix of a file can be queried", () => {
  const source = "enum class E(a: Int) { X(1) { fun q() = 1 }; init { for ((i, j) in x) try { } catch (e: T) { when (val r = 1) { else -> { p: (Int) -> Unit -> p } } } } }";
  for (let i = 0; i <= source.length; i++) {
    localsInScope(source.slice(0, i), i);
  }
});
