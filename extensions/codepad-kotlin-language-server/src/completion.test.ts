import test from "node:test";
import assert from "node:assert/strict";
import { completionsAt, type Completion, type CompletionOptions } from "./completion";

const BLOCKS = ["if", "if / else", "for", "fun", "class", "when"].map((label) => ({
  id: label.replace(" / ", "-"),
  label,
  template: `${label} $0`,
}));

/** Completions at the "|" in `source`. */
function complete(source: string, options: CompletionOptions = {}): Completion[] {
  const offset = source.indexOf("|");
  return completionsAt(source.slice(0, offset) + source.slice(offset + 1), offset, options);
}

const labels = (source: string, options?: CompletionOptions) => complete(source, options).map((c) => c.label);

function assertOffers(source: string, wanted: string[], unwanted: string[] = [], options?: CompletionOptions): void {
  const found = labels(source, options);
  for (const label of wanted) {
    assert.ok(found.includes(label), `${label} missing at ${source}\n${found.join(", ")}`);
  }
  for (const label of unwanted) {
    assert.ok(!found.includes(label), `${label} offered at ${source}`);
  }
}

test("offers names in scope, nearest first", () => {
  const found = labels("val top = 1\nclass A(val prop: Int) {\n  fun m(param: Int) {\n    val local = 1\n    |\n    val later = 2\n  }\n}");
  assert.deepEqual(found.slice(0, 5), ["local", "param", "prop", "m", "top"]);
  // Still there as a word, but not as a variable.
  assert.equal(complete("fun f() {\n  |\n  val later = 2\n}").find((c) => c.label === "later")?.kind, "word");
});

test("the result doesn't depend on how much is typed", () => {
  const at = (typed: string) => labels(`fun f(name: String) {\n  ${typed}|\n}`).filter((l) => l !== typed);
  assert.deepEqual(at("na"), at(""));
  assert.deepEqual(at("wh"), at(""));
});

test("functions come with parentheses", () => {
  const source = (call: string) => `fun none() = 1\nfun some(a: Int, b: String): Int = 1\nfun block(run: () -> Unit) {}\nfun f() { ${call} }`;
  const insert = (call: string, label: string) => complete(source(call)).find((c) => c.label === label)?.insertText;
  assert.equal(insert("|", "none"), "none()");
  assert.equal(insert("|", "some"), "some($1)$0");
  assert.equal(insert("|", "block"), "block { $0 }");
  assert.equal(insert("so|(1)", "some"), undefined);
  assert.equal(insert("::|", "some"), undefined);
  assert.equal(complete(source("|")).find((c) => c.label === "some")?.detail, "(a: Int, b: String): Int");
});

test("offers types where a type goes", () => {
  const source = (type: string) => `class Customer(val name: String)\ninterface Shape\nfun <T> f(a: Int) { ${type} }`;
  for (const place of ["val x: |", "val x: List<|>", "x as |", "x is |", "val x: (|) -> Unit = y"]) {
    assertOffers(source(place), ["Customer", "Shape", "String", "T"], ["f", "a", "println", "if", "name"]);
  }
  assertOffers("class Customer\nfun f(a: |) {}", ["Customer", "Int"]);
  assertOffers("class Customer\nfun f(): |", ["Customer", "Int"]);
  assertOffers("open class Base\nclass Customer : |", ["Base"]);
});

test("offers nothing while something is being named", () => {
  for (const source of ["fun f() { val | }", "fun |", "class |", "fun f(|) {}", "fun f() { for (|) {} }", "package |", "import |", "enum class E { A, | }"]) {
    assert.deepEqual(labels(source, { blocks: BLOCKS }), [], source);
  }
});

test("offers nothing in comments, text and numbers", () => {
  for (const body of ["// a|", "/* | */", '"a|"', '"""a | b"""', "1|", "'|'"]) {
    assert.deepEqual(labels(`fun f(x: Int) { ${body}\n}`), [], body);
  }
});

test("offers names in string templates", () => {
  assertOffers('fun f(name: String) { println("Hi $|") }', ["name"], ["println", "if"]);
  assertOffers('fun f(name: String) { println("Hi ${|}!") }', ["name", "println", "if"], ["for"]);
});

test("offers members of a class, object or enum by name", () => {
  const source = (body: string) => `
enum class Color { RED, GREEN; fun mix() = 1 }
object Config { val path = ""; fun load() {} }
class A(val own: Int) { class Nested; companion object { fun make() = A(1) } fun g(Color2: Color) { ${body} } }`;
  assertOffers(source("Color.|"), ["RED", "GREEN", "entries"], ["mix", "if", "own"]);
  assertOffers(source("Config.|"), ["path", "load"]);
  assertOffers(source("Config.lo|"), ["path", "load"]);
  assertOffers(source("A.|"), ["Nested", "make"], ["own"]);
  assertOffers(source("this.|"), ["own", "g"], ["make", "Nested"]);
  assertOffers(source("Color::|"), ["RED", "class"]);
  assertOffers(source("::|"), ["own", "g", "A"], ["if"]);
  assertOffers(source("Color2.|"), ["mix"], ["RED"]);
  // Its type isn't in this file.
  assert.deepEqual(labels(source("own.|")), []);
});

test("a nested class can't use its outer instance", () => {
  assertOffers("class A(val a: Int) { companion object { val c = 1 } class B(val b: Int) { fun f() { | } } }", ["b", "c", "B"], []);
  const isMember = (source: string) => complete(source).some((c) => c.label === "aa" && c.kind === "property");
  assert.equal(isMember("class A(val aa: Int) { class B { fun f() { | } } }"), false);
  assert.equal(isMember("class A(val aa: Int) { inner class B { fun f() { | } } }"), true);
});

test("offers the names of a call's arguments", () => {
  const source = (call: string) => `fun greet(name: String, times: Int) {}\nfun f() { ${call} }`;
  assert.deepEqual(labels(source("greet(|)")).slice(0, 2), ["name =", "times ="]);
  assertOffers(source('greet(name = "a", |)'), ["times ="], ["name ="]);
  assertOffers(source("greet(g(|))"), [], ["name ="]);
  assertOffers(source("greet(name = |)"), [], ["times ="]);
});

test("offers extensions only where something they extend is \"this\"", () => {
  const source = (body: string) => `class Text; class Items<T>; class A; class B\nfun Text.shout() = 1\nfun Items<A>.total() = 1\n${body}`;
  const functions = (body: string) =>
    complete(source(body)).filter((c) => c.kind === "function" && (c.label === "shout" || c.label === "total")).map((c) => c.label);
  assert.deepEqual(functions("fun Text.f() { | }"), ["shout"]);
  assert.deepEqual(functions("fun Items<A>.f() = |"), ["total"]);
  assert.deepEqual(functions("fun Items<B>.f() = |"), []);
  assert.deepEqual(functions("fun f() { | }"), []);
});

test("an extension can use the class it extends", () => {
  const source = (body: string) => `class A(val own: Int) { class Nested }\n${body}`;
  const property = (body: string) => complete(source(body)).some((c) => c.label === "own" && c.kind === "property");
  assert.equal(property("fun A.f() = |"), true);
  assert.equal(property("val A.f get() = this.|"), true);
  assert.equal(property("fun f() = |"), false);
});

test("keywords fit the place", () => {
  assertOffers("class A(|)", ["val", "private val"], ["fun", "if"]);
  assertOffers("class A(val x: Int, private |)", ["val", "var"], ["private val"]);
  assertOffers("|", ["fun", "class", "import", "data class"], ["if", "return", "init"]);
  assertOffers("private |", ["fun", "val", "class"], ["private"]);
  assertOffers("class A {\n  |\n}", ["fun", "override", "init", "companion object"], ["if", "import"]);
  assertOffers("class A {\n  private |\n}", ["fun", "val"], ["if"]);
  assertOffers("fun f() {\n  |\n}", ["val", "if", "for", "return"], ["import", "break", "this", "else"]);
  assertOffers("fun f() {\n  while (a) {\n    |\n  }\n}", ["break", "continue"]);
  assertOffers("fun f() {\n  xs.map {\n    |\n  }\n}", ["val"], ["break"]);
  assertOffers("fun f() { val a = | }", ["true", "null", "if", "object"], ["val", "for", "return"]);
  assertOffers("fun f() { if (a) { } | }", ["else"], ["catch", "val"]);
  assertOffers("fun f() {\n  if (a) {\n  }\n  |\n}", ["else", "val"]);
  assertOffers("fun f() { try { } | }", ["catch", "finally"], ["else"]);
  assertOffers("fun f() { for (x |) {} }", ["in"], ["val"]);
  assertOffers("fun f() {\n  for ((a, b) |\n}", ["in"], ["val"]);
  assertOffers("fun f(a: |) {}", ["suspend"], ["if"]);
  assertOffers("fun f() { when (x) {\n  |\n} }", ["else", "is", "in"], ["val"]);
  assertOffers("fun f() { if (x |) {} }", ["is", "in", "as"], ["val"]);
  assertOffers("|", ["println", "import", "val"], [], { isScript: true });
});

test("blocks replace the keywords they start with", () => {
  const found = complete("fun f() {\n  |\n}", { blocks: BLOCKS });
  assert.deepEqual(found.filter((c) => c.label.startsWith("if")).map((c) => [c.label, c.kind]), [["if", "block"], ["if / else", "block"]]);
  assertOffers("fun f() { val a = | }", ["if / else", "when"], ["for", "fun"], { blocks: BLOCKS });
  assertOffers("|", ["fun", "class", "val"], ["for", "if"], { blocks: BLOCKS });
  assertOffers("class A {\n  |\n}", ["fun", "val"], ["for"], { blocks: BLOCKS });
});

test("offers \"it\" in a lambda that doesn't name its parameter", () => {
  assertOffers("fun f() { xs.map { | } }", ["it"]);
  assertOffers("fun f() { xs.map { x -> | } }", ["x"], ["it"]);
});

test("words from elsewhere come last and once", () => {
  const found = complete("fun f(name: String) { | }", { words: ["name", "elsewhere"] });
  assert.equal(found.filter((c) => c.label === "name").length, 1);
  assert.equal(found[found.length - 1].label, "elsewhere");
});

test("never throws, wherever the cursor is", () => {
  const source = 'class A(val b: Int) : B { fun <T> c(d: List<T>) = when (d) { is E.F -> "$d ${f { it }}" else -> { g@ for (h in i) {} } } }';
  for (let i = 0; i <= source.length; i++) {
    completionsAt(source, i, { blocks: BLOCKS });
    completionsAt(source.slice(0, i), i, { blocks: BLOCKS });
    completionsAt(source.slice(i), 0, { blocks: BLOCKS });
  }
});
