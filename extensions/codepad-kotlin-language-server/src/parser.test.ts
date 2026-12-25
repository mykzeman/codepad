import test from "node:test";
import assert from "node:assert/strict";
import type * as ast from "./ast";
import { parseKotlin } from "./parser";

/** Each error as `the marked code: message`. */
function errors(source: string, isScript = false): string[] {
  return parseKotlin(source, { isScript }).errors.map((e) => `${source.slice(e.start, e.end)}: ${e.message}`);
}

/** Checks code inside a function. */
const bodyErrors = (body: string) => errors(`fun f() {\n${body}\n}\n`).join("\n");

const assertValid = (source: string) => assert.deepEqual(errors(source), [], source);

function firstStatement(body: string): ast.Statement {
  const { file, errors } = parseKotlin(`fun f() {\n${body}\n}`);
  assert.deepEqual(errors, []);
  const [f] = file.statements;
  assert.ok(f.kind === "function" && f.body?.kind === "block");
  return f.body.statements[0];
}

/** A tree without its offsets, for comparing. */
const shape = (node: unknown): unknown =>
  JSON.parse(JSON.stringify(node, (key, value: unknown) => (key === "start" || key === "end" ? undefined : value)));

const name = (text: string) => ({ kind: "name", text });
const call = (callee: unknown, ...values: unknown[]) => ({
  kind: "call",
  callee,
  typeArguments: [],
  arguments: values.map((value) => ({ value })),
});

// --- The tree ---

test("operators nest by precedence", () => {
  assert.deepEqual(shape(firstStatement("a + b * c == d || e")), {
    kind: "binary",
    operator: "||",
    left: {
      kind: "binary",
      operator: "==",
      left: {
        kind: "binary",
        operator: "+",
        left: name("a"),
        right: { kind: "binary", operator: "*", left: name("b"), right: name("c") },
      },
      right: name("d"),
    },
    right: name("e"),
  });
});

test("a line break ends a statement unless the next line continues it", () => {
  const count = (body: string) => {
    const [f] = parseKotlin(`fun f() {\n${body}\n}`).file.statements;
    return f.kind === "function" && f.body?.kind === "block" ? f.body.statements.length : -1;
  };
  assert.equal(count("a\n+b"), 2);
  assert.equal(count("a +\nb"), 1);
  assert.equal(count("a\n.b()\n?.c"), 1);
  assert.equal(count("a\n?: b\n&& c"), 1);
  assert.equal(count("(a\n+ b)"), 1);
  assert.equal(count("a\n(b)"), 2);
});

test("calls take named arguments and a trailing lambda", () => {
  assert.deepEqual(shape(firstStatement("a.b(x = 1) { it }")), {
    kind: "call",
    callee: { kind: "member", receiver: name("a"), isSafe: false, name: { text: "b" } },
    typeArguments: [],
    arguments: [
      { name: { text: "x" }, value: { kind: "literal", type: "number" } },
      { value: { kind: "lambda", statements: [name("it")] } },
    ],
  });
});

test("tells type arguments from comparisons", () => {
  const generic = firstStatement("a<B>(c)");
  assert.ok(generic.kind === "call" && generic.typeArguments.length === 1);
  const comparison = firstStatement("a < b && c > d");
  assert.ok(comparison.kind === "binary" && comparison.operator === "&&");
});

test("string templates are parsed, with positions in the whole file", () => {
  const source = 'val s = "a $b ${c("${d}")}"';
  const [property] = parseKotlin(source).file.statements;
  assert.ok(property.kind === "property" && property.initializer?.kind === "string");
  const [b, c] = property.initializer.templates;
  assert.deepEqual(shape(b), name("b"));
  assert.deepEqual(shape(c), call(name("c"), { kind: "string", templates: [name("d")] }));
  assert.equal(source.slice(c.start, c.end), 'c("${d}")');
});

test("declarations keep their parts", () => {
  const source = "class A<T : B>(val x: Int = 1, y: C) : D(y), E by x { fun List<T>?.g(z: Int): T = z; init { } }";
  const [a] = parseKotlin(source).file.statements;
  assert.ok(a.kind === "class");
  assert.equal(a.name?.text, "A");
  assert.deepEqual(a.typeParameters.map((p) => p.name.text), ["T"]);
  assert.deepEqual(a.parameters?.map((p) => [p.name?.text, p.isProperty, p.defaultValue !== undefined]), [["x", true, true], ["y", false, false]]);
  assert.deepEqual(a.supertypes.map((s) => [s.arguments?.length, s.delegate !== undefined]), [[1, false], [undefined, true]]);
  const [g, init] = a.members;
  assert.ok(g.kind === "function" && g.receiver?.kind === "nullableType");
  assert.equal(source.slice(g.receiver.start, g.receiver.end), "List<T>?");
  assert.equal(source.slice(g.start, g.end), "fun List<T>?.g(z: Int): T = z");
  assert.equal(init.kind, "initializer");
});

test("half-typed code still gives a tree to complete from", () => {
  const { file } = parseKotlin("fun f() {\n  customer.\n}\nfun g() {}");
  const [f, g] = file.statements;
  assert.ok(f.kind === "function" && f.body?.kind === "block" && g.kind === "function");
  assert.deepEqual(shape(f.body.statements[0]), { kind: "member", receiver: name("customer"), isSafe: false });
});

// --- Valid code ---

test("accepts declarations in all their forms", () => {
  for (const source of [
    '@file:Suppress("x")\n@file:[JvmName("A") B]\npackage a.b\nimport a.b.*; import c.d as e',
    "enum class E(val a: Int) { @X A(1) { override fun x() = 1 }, B(2),; companion object { val z = 1 } }",
    "enum class E { A, B }\nenum class Empty",
    "data object D\nfun interface F { fun run() }\nannotation class An(vararg val x: String, val y: Array<String> = [\"a\"])",
    "typealias H<T> = suspend (T, name: String) -> Unit",
    "class Del(b: B) : A by b, C by foo(b) { constructor(x: Int) : this(B()) { } }",
    "class N @Inject private constructor(val x: Int = 3,) : Foo<Int>(), Bar where T : X, T : Y",
    "val <T : Any> List<T>?.ext: Int get() = 1\nval String?.n get() = 3\nvar p: Int = 0; private set",
    "class Q {\n lateinit var c: String\n val e: Int\n  get() { return 1 }\n companion object\n private val g = 1\n}",
    "fun (A.() -> B).recv() {}\nexpect fun ex(x: Int): String",
    "class NL\n{\n}\nfun nl()\n{\n}",
    "context(l: Logger, _: Foo) fun ctx(g: context(A) () -> Unit) {}",
    "fun data(value: Int, open: Int) {}\nval inner = 1",
    "val f: ((Int) -> Unit)? = null\nval g: A.B<*, in C, out D>.() -> Unit = {}\nval h: T & Any = x",
  ]) {
    assertValid(source);
  }
});

test("accepts statements and expressions in all their forms", () => {
  for (const body of [
    "when (val x = r()) { is A, !is B -> {} ; in 1..2, !in xs -> 1; is C if r.x > 3 -> 2; else -> 4 }",
    "when {\n a >= b && c<d -> y += 1\n b -> if (z) return\n else -> return\n}",
    "if (a) b else if (c) d else { e }\nif (a) ; else b\nval x = if (a) { 1 } else { 2 } + 3",
    "for ((i, v) in xs) f(i)\nouter@ for (x: Int in 0..<10 step 2) { break@outer }",
    "do { val z = 1 } while (z < 2)\nwhile (true);",
    "try { } catch (e: A) { } catch (e: B,) { } finally { }",
    "val (a, b: Int, _) = t\nval lam = { a: Int, (b, c): P<Int>, _ -> a }",
    "a?.b!!.c?.let { it }?.d ?: return\nxs.map label@{ return@label it }",
    "this@Foo.bar(); super<A>.x(); super@Foo.y()",
    "String::length; ::main; List<String>::size; String?::foo; Int::class.java",
    "x as? String ?: y as Int\na !in b; a !is B; a to b shl 2",
    "val o = object : A(1), B { override val x = 1 }\nval p = object { }",
    "val anon = fun Int.(x: Int): Int = this + x\nfoo(fun(x) { }, *arr, name = 1, )",
    "@Suppress(\"x\") val t = 1\n@Foo bar()\n@Ann { }",
    "suspend { 1 }\nsuspend fun s() {}\ndata class Pt(val x: Int)\nfun local() = 1",
    "val value = 1; val open = value; data.x; open; inner(1); get(); by(2); context(open)",
    "val m = $$\"\"\"{ \"$schema\": $${x} $$y }\"\"\"\nval r = \"\"\"raw \\q ${x} \"q\" \"\"\"\"",
    "'\\n'; '\\u0041'; '$'; '\"'; \"\\u0041 \\$ $ $1\"",
    "a[1, 2][3] = 4; a.b.c += 1; -a.b; !!a; ++i; i-- - -1; (a.b)(); a.(b)(c)",
    "val s = \"${if (a) \"b\" else \"c\"}\"",
  ]) {
    assert.equal(bodyErrors(body), "", body);
  }
});

test("statements are allowed at the top level of a script only", () => {
  const source = '#!/usr/bin/env kotlin\nplugins { kotlin("jvm") version "1.9" }\nx.y = 3\nfun f() = 1';
  assert.deepEqual(errors(source, true), []);
  assert.match(errors(source)[0], /Other code goes inside a function/);
});

// --- Errors ---

test("points at the brace that was never closed, going by indentation", () => {
  const source = "class A {\n  fun b() {\n    if (x) {\n      y()\n  }\n\n  fun c() {\n  }\n}\n";
  const [error, ...rest] = parseKotlin(source).errors;
  assert.deepEqual(rest, []);
  assert.match(error.message, /^This '\{' is never closed/);
  assert.equal(error.start, source.indexOf("{", source.indexOf("if")));
});

test("reports unmatched and missing brackets", () => {
  assert.deepEqual(errors("fun a() {}\n}\nfun b() {}"), ["}: This '}' has no matching '{'"]);
  assert.equal(bodyErrors("foo(1"), "1: Missing ')' to close the '('");
  assert.equal(bodyErrors("foo(1 2)"), "2: Expected ',' or ')' here");
  assert.equal(bodyErrors("foo())"), "): This ')' has no matching '('");
  assert.equal(bodyErrors("val a = foo(\nval b = 1"), "(: Expected a value after '('");
});

test("reports unclosed text, templates and comments", () => {
  assert.equal(bodyErrors('val a = "oops\nval b = 1'), '"oops: This text is missing its closing quote');
  assert.equal(bodyErrors('val a = "${b"'), "${: This '${' is never closed. Add '}' after the value.");
  assert.deepEqual(errors("fun f() {\n/* oops\n}"), ["/*: This comment is never closed. Add '*/' where it ends."]);
  assert.match(bodyErrors("val c = 'ab'"), /Use double quotes for text/);
  assert.match(bodyErrors('val p = "C:\\dir"'), /^\\d: This isn't a valid escape/);
  assert.equal(bodyErrors('"a ${b +} c"'), "+: Expected a value after '+'");
});

test("reports unfinished declarations where the gap is", () => {
  assert.equal(bodyErrors("val a =\nval b = 1"), "=: Expected a value after '='");
  assert.deepEqual(errors("class {}"), ["{: Expected a name after 'class'"]);
  assert.deepEqual(errors("fun (x: Int) {}"), ["(: Expected a function name after 'fun'"]);
  assert.deepEqual(errors("fun f(x) {}"), ["x: Expected a type for this parameter, like 'x: Int'"]);
  assert.deepEqual(errors("val when = 1"), ["when: 'when' is a Kotlin keyword, so it can't be used as a name"]);
  assert.deepEqual(errors("fun f() {}\nimport a.b"), ["import: 'import' has to come before the rest of the code"]);
  assert.deepEqual(errors("enum class E { A, B fun c() {} }"), ["fun: Expected ';' after the last enum entry"]);
});

test("reports mistakes in control flow", () => {
  assert.equal(bodyErrors("if (a = b) { }"), "=: '=' stores a value. Use '==' to compare.");
  assert.equal(bodyErrors("try { }"), "try: 'try' needs a 'catch' or 'finally' after it");
  assert.equal(bodyErrors("else { }"), "else: This 'else' has no matching 'if'");
  assert.equal(bodyErrors("when (x) {\n 1 2\n else -> 3\n}"), "2: Expected '->' and what to do in this case");
  assert.equal(bodyErrors("for (i of xs) { }"), "of: Expected 'in' and what to loop over");
});

test("reports each broken statement once and carries on", () => {
  const found = bodyErrors("val a = )))\nval b = 1\nfoo(,,,)\nval c = 2 3 4").split("\n");
  assert.equal(found.length, 3);
});

// --- Robustness ---

test("nested code that keeps failing stays fast", () => {
  const pieces = ["fun(){", "fun A.(){", "a @A{", "@A({", "(a{", "a<(", "context(", "when(x){a->{", "class A @B({", "val x = 1 @A({", '"${'];
  const started = performance.now();
  for (const piece of pieces) {
    parseKotlin("fun f() {" + piece.repeat(25));
    parseKotlin("val x = " + piece.repeat(25));
  }
  assert.ok(performance.now() - started < 2000);
});

test("never throws, however deep or broken", () => {
  parseKotlin("val x = " + "(".repeat(50_000));
  const source = 'class A(val b: Int) { fun <T> c(d: List<T>) = when (d) { is E -> "${f { it }}" else -> { g@ for (h in i) {} } } }';
  for (let i = 0; i <= source.length; i++) {
    for (const code of [source.slice(0, i), source.slice(i), source.slice(0, i) + source.slice(i + 1)]) {
      for (const { start, end } of parseKotlin(code).errors) {
        assert.ok(0 <= start && start <= end && end <= code.length);
      }
    }
  }
});
