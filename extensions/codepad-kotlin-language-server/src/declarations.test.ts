import test from "node:test";
import assert from "node:assert/strict";
import { parseDeclarations, type Declaration } from "./declarations";

/** One line per declaration, children indented. */
function outline(source: string, declarations = parseDeclarations(source), indent = ""): string[] {
  return declarations.flatMap((d) => [
    `${indent}${d.kind} ${d.name}${d.detail ? ` ${d.detail}` : ""}`,
    ...outline(source, d.children as Declaration[], `${indent}  `),
  ]);
}

test("top-level declarations", () => {
  const source = `
    @file:JvmName("Main")
    package com.example.data
    import kotlin.math.*
    const val LIMIT: Int = 10
    var count = 0
    typealias Handler<K> = Map<K, (Int) -> Unit>
    fun main() { val local = 1; fun nested() {} }
    fun add(a: Int, b: Int): Int = a + b
    object Singleton
    interface Shape
    fun interface Action { fun run() }
  `;
  assert.deepEqual(outline(source), [
    "property LIMIT : Int",
    "property count",
    "typealias Handler <K> = Map<K, (Int) -> Unit>",
    "function main ()",
    "function add (a: Int, b: Int): Int",
    "object Singleton",
    "interface Shape",
    "interface Action",
    "  function run ()",
  ]);
});

test("class members, primary constructor properties and companions", () => {
  const source = `
    data class User(val name: String, private var tags: Map<String, Int> = mapOf("a" to 1), plain: Int) : Base(plain), Other {
      constructor() : this("", emptyMap(), 0) { println() }
      init { val hidden = 1 }
      val upper: String get() = name.uppercase()
      var age = 0
        private set
      var size: Int
        get() { return 1 }
        set(value) { field = value }
      companion object { fun create() = User() }
      class Nested
      override fun toString(): String { return name }
    }
    val after = 1
  `;
  assert.deepEqual(outline(source), [
    "class User (val name: String, private var tags: Map<String, Int> = mapOf(\"a\" to 1), plain: Int) : Base(plain), Other",
    "  property name : String",
    "  property tags : Map<String, Int>",
    "  constructor constructor ()",
    "  property upper : String",
    "  property age",
    "  property size : Int",
    "  object Companion",
    "    function create ()",
    "  class Nested",
    "  function toString (): String",
    "property after",
  ]);
});

test("enum entries come before members", () => {
  const source = `
    enum class Color(val rgb: Int) {
      RED(0xFF0000) { override fun hex() = "r" },
      @Deprecated("x") GREEN(0x00FF00),
      ;
      open fun hex() = "?"
    }
    enum class Plain { A, B }
    enum class MissingSemicolon { A, B
      private val x = 1
    }`;
  assert.deepEqual(outline(source), [
    "enum Color (val rgb: Int)",
    "  property rgb : Int",
    "  enumEntry RED (0xFF0000)",
    "    function hex ()",
    "  enumEntry GREEN (0x00FF00)",
    "  function hex ()",
    "enum Plain",
    "  enumEntry A",
    "  enumEntry B",
    "enum MissingSemicolon",
    "  enumEntry A",
    "  enumEntry B",
    "  property x",
  ]);
});

test("receivers and generics don't hide the name", () => {
  const source = `
    fun <T : Comparable<T>> List<T>.top(): T where T : Any = first()
    fun Map<String, Int>?.sum() = 0
    fun (() -> Unit).twice() {}
    val <T> List<T>.second: T get() = this[1]
    fun String.Companion.empty() = ""
    fun \`has spaces\`() {}
  `;
  assert.deepEqual(outline(source), [
    "function top (): T where T : Any",
    "function sum ()",
    "function twice ()",
    "property second : T",
    "function empty ()",
    "function `has spaces` ()",
  ]);
});

test("initializers are skipped to their real end", () => {
  const source = `
    val a = mutableMapOf<String, Int>()
    val b = listOf(1)
      .map { val inner = it; inner }
      ?: object : Foo { fun hidden() {} }
    val c =
      object : Foo { fun hidden() {} }
    val d = if (x)
      object : Foo { fun hidden() {} }
    else
      fun(y: Int) = y
    val e by lazy { val hidden = 1; hidden }
    val f = map.get("x")
    val g = Foo::class
    val h = obj.constructor
    class Z`;
  assert.deepEqual(outline(source), ["a", "b", "c", "d", "e", "f", "g", "h"].map((n) => `property ${n}`).concat("class Z"));
  const a = parseDeclarations(source)[0];
  assert.equal(source.slice(a.start, a.end), "val a = mutableMapOf<String, Int>()");
});

test("headers may span lines", () => {
  const source = `
    class A
      @Inject internal constructor(val x: Int)
      : Base()
    {
      fun m()
      : Int
      { return 1 }
    }
    class B
    private class C`;
  assert.deepEqual(outline(source), [
    "class A @Inject internal constructor(val x: Int) : Base()",
    "  property x : Int",
    "  function m () : Int",
    "class B",
    "class C",
  ]);
});

test("ranges cover modifiers and body; name ranges cover just the name", () => {
  const source = "@A private fun foo() { }\nval x = 1";
  const [foo] = parseDeclarations(source);
  assert.equal(source.slice(foo.start, foo.end), "@A private fun foo() { }");
  assert.equal(source.slice(foo.nameStart, foo.nameEnd), "foo");
});

test("destructuring in scripts declares each name", () => {
  assert.deepEqual(outline("val (a, _, b: Int) = triple\nfor (i in 1..2) { val hidden = i }"), ["property a", "property b : Int"]);
});

test("half-typed code doesn't lose the declarations after it", () => {
  const next = "fun next() {}";
  for (const broken of ["fun", "fun foo", "fun foo(", "fun foo(a: List<", "val", "val x =", "val x: ", "class", "class A(", "class A :",
    'val s = "abc', 'val s = "${a', "@", "private", "fun <T", "typealias X =", "val x = foo(1, "]) {
    assert.ok(outline(`${broken}\n${next}`).includes("function next ()"), `lost after ${JSON.stringify(broken)}`);
  }
  // An unclosed "(" in a method body stays inside that method.
  assert.deepEqual(outline("class A { fun f() { g(1, }\n fun h() {} }\nval z = 1"), [
    "class A", "  function f ()", "  function h ()", "property z",
  ]);
});

test("every prefix of a file parses, with valid ranges", () => {
  const source = 'enum class E(val a: Int) { X(1) { fun q() = "${a}" }; companion object {} }\n@A(1) val <T> T.p: Map<T, Int> by lazy { 1 }';
  const check = (declarations: readonly Declaration[], start: number, end: number): void => {
    for (const d of declarations) {
      assert.ok(start <= d.start && d.start <= d.nameStart && d.nameStart < d.nameEnd && d.nameEnd <= d.end && d.end <= end);
      check(d.children, d.start, d.end);
    }
  };
  for (let i = 0; i <= source.length; i++) {
    check(parseDeclarations(source.slice(0, i)), 0, i);
  }
});
