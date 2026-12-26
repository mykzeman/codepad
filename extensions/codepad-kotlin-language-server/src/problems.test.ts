import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { FileModel } from "./fileModel";
import { parseKotlin } from "./parser";
import { closest, problemsIn, type Problem } from "./problems";
import { Project } from "./project";
import { readSourceFile } from "./symbols";

const folder = path.join(__dirname, "..", "stdlib");
const library = readdirSync(folder)
  .filter((name) => name.endsWith(".kt"))
  .map((name) => {
    const source = readFileSync(path.join(folder, name), "utf8");
    return readSourceFile(name, source, parseKotlin(source).file, { isLibrary: true });
  });
const foreign = readdirSync(folder)
  .filter((name) => name.endsWith(".names.txt"))
  .flatMap((name) => readFileSync(path.join(folder, name), "utf8").trim().split("\n"));

const FILES = {
  "Shop.kt": `package shop
data class Customer(val name: String, var age: Int, val email: String?, val boss: Customer? = null) { fun greet() = "Hi " + name }
sealed interface Shape
class Circle(val radius: Double) : Shape
class Dog(val name: String) { constructor() : this("Rex") }
fun discount(price: Double, percent: Int = 10): Double = price * percent / 100
fun overloaded(a: Int) = a
fun overloaded(a: String) = a
fun <T> T?.orOops(): String = "oops"
inline fun <T> T.setUp(block: T.() -> Unit): T { block(); return this }`,
  "Tools.kt": "package tools\nclass Hammer\nfun hit(times: Int) {}\nfun Hammer.swing() {}",
};

function projectWith(files: Record<string, string>): Project {
  const project = new Project((p, uri) => (files[uri] === undefined ? undefined : new FileModel(p, uri, files[uri])));
  library.forEach((file) => project.set(file));
  foreign.forEach((name) => project.foreignNames.add(name));
  Object.entries(files).forEach(([uri, source]) => project.set(readSourceFile(uri, source, parseKotlin(source).file)));
  return project;
}
const project = projectWith(FILES);

function problems(source: string, isWholeProject = true): Problem[] {
  assert.deepEqual(parseKotlin(source).errors, [], source);
  return problemsIn(new FileModel(project, "Main.kt", source), { isWholeProject });
}
const inFunction = (code: string) => `package shop\nfun test(c: Customer, maybe: Customer?, any: Any, names: List<String>) {\n${code}\n}`;
const errors = (code: string) => problems(inFunction(code)).filter((p) => p.severity === "error");

const applied = (source: string, { fixes }: Problem, index = 0) =>
  [...fixes[index].edits].sort((a, b) => b.start - a.start).reduce((text, { start, end, text: added }) => text.slice(0, start) + added + text.slice(end), source);

/** Checks what's reported for a line of code, and what the first fix makes of it. */
function check(cases: Record<string, [message: string, fixed?: string]>): void {
  for (const [code, [message, fixed]] of Object.entries(cases)) {
    const found = errors(code);
    assert.deepEqual(found.map((p) => p.message), [message], code);
    if (fixed !== undefined) {
      assert.equal(applied(inFunction(code), found[0]), inFunction(fixed));
    } else {
      assert.deepEqual(found[0].fixes, [], code);
    }
  }
}

function checkFine(...cases: string[]): void {
  for (const code of cases) {
    assert.deepEqual(errors(code).map((p) => p.message), [], code);
  }
}

test("misspelled names", () => {
  check({
    "printn(1)": ["Nothing called 'printn' can be found here. Did you mean 'println'?", "println(1)"],
    "println(nmaes)": ["Nothing called 'nmaes' can be found here. Did you mean 'names'?", "println(names)"],
    "println(c.nmae)": ["Nothing called 'nmae' can be found here. Did you mean 'name'?", "println(c.name)"],
    "println(names.szie)": ["Nothing called 'szie' can be found here. Did you mean 'size'?", "println(names.size)"],
    "val x: Custmer = c": ["Nothing called 'Custmer' can be found here. Did you mean 'Customer'?", "val x: Customer = c"],
    "println(c.wallet)": ["A Customer has nothing called 'wallet'."],
    "println(\"$banana\")": ["Nothing called 'banana' can be found here."],
  });
});

test("names that need an import", () => {
  const source = "package shop\nfun f() { Hammer() }";
  const [problem] = problems(source);
  assert.equal(problem.message, "'Hammer' has to be imported before it can be used.");
  assert.equal(applied(source, problem), "package shop\n\nimport tools.Hammer\nfun f() { Hammer() }");
  const extension = "package shop\nimport tools.Hammer\nfun f(h: Hammer) { h.swing() }";
  assert.equal(problems(extension)[0].fixes[0].title, "Import tools.swing");
});

test("keeps quiet about what it can't know", () => {
  const quiet = (source: string, isWhole = true) => assert.deepEqual(problems(source, isWhole).map((p) => p.message), [], source);
  quiet("import androidx.compose.Text\nfun f() { Text(\"hi\"); Text.make().banana }");
  quiet("import androidx.compose.*\nfun f() { Text(\"hi\") }");
  quiet("import android.app.Activity\nclass Main : Activity() { fun f() { setContentView(R.layout.main); finish() } }");
  quiet("import lib.dsl\nfun f() { dsl { banana() } }");
  quiet("import lib.Dsl\nfun f(d: Dsl) { with(d) { banana() } }");
  quiet("package shop\nfun f() { somethingInAnotherFile() }", false);
  quiet("expect class Clock\nfun f(c: Clock) { c.tick() }");
  assert.deepEqual(problemsIn(new FileModel(new Project(), "Main.kt", "fun f() { println(banana) }")), [], "without a library");
});

test("leaves correct code alone", () => {
  checkFine(
    "val list = mutableListOf(1); list += 2; list.removeIf { it > 1 }",
    "if (any is Circle) println(any.radius)",
    "if (any !is Circle) return\nprintln(any.radius)",
    "any as Circle\nprintln(any.radius)",
    "when { any !is Circle -> {}\n else -> println(any.radius) }",
    "with(c) { println(name + age) }",
    "c.setUp { println(name) }",
    "val block: Customer.() -> Unit = { greet() }; c.block()",
    "names.map { it.length }.forEach { println(it) }",
    "\"Ann\".toLowerCase()",
    "for ((i, n) in names.withIndex()) println(n + i)",
    "names.first().let { n -> println(n.uppercase()) }",
    "buildString { append(1); appendCodePoint(65) }",
    "val (name, age) = c; println(name + age)",
    "Dog(); Dog(\"Max\"); overloaded(1); overloaded(\"\")",
  );
});

test("things that may be null", () => {
  check({
    "println(maybe.name)": ["'maybe' may be null, so '.name' might fail. Use '?.' to skip it then.", "println(maybe?.name)"],
    "println(c.email.length)": ["'c.email' may be null, so '.length' might fail. Use '?.' to skip it then.", "println(c.email?.length)"],
  });
  const code = "println(maybe.name)";
  assert.equal(applied(inFunction(code), errors(code)[0], 1), inFunction("println(maybe!!.name)"));
  checkFine(
    "println(maybe?.name)",
    "println(maybe!!.name)",
    "println(maybe.orOops() + maybe.toString() + c.email.isNullOrEmpty())",
    "if (maybe != null) println(maybe.name)",
    "maybe ?: return\nprintln(maybe.name)",
    "requireNotNull(maybe)\nprintln(maybe.name)",
    "maybe?.boss?.let { println(it.name) }",
    "maybe?.let { it.greet() }",
  );
});

test("changing what can't be changed", () => {
  check({
    "val n = 1\nn = 2": ["'n' is a 'val', so it can't be changed.", "var n = 1\nn = 2"],
    "val n = 1\nprintln(n)\nn++": ["'n' is a 'val', so it can't be changed.", "var n = 1\nprintln(n)\nn++"],
    "c.name = \"Bob\"": ["'name' is a 'val', so it can't be changed."],
    "c = c.copy(age = 2)": ["'c' is a parameter, so it can't be changed. Copy it into a 'var' first."],
  });
  checkFine("var n = 1\nn += 2\nprintln(n)", "c.age++", "val n: Int\nif (any == 1) n = 1 else n = 2\nprintln(n)", "val l = mutableListOf(1)\nl += 1");
});

test("wrong arguments", () => {
  check({
    "discount()": ["discount also needs price: Double.", "discount(price = TODO())"],
    "Customer(\"Ann\", 3)": ["Customer also needs email: String?.", "Customer(\"Ann\", 3, email = TODO())"],
    "discount(1.0, 2, 3)": ["discount takes only 2 things, so this is one too many."],
    "discount(1.0, percnt = 3)": ["discount has no parameter called 'percnt'.", "discount(1.0, percent = 3)"],
    "discount(\"a\")": ["This is a String, but 'price' is a Double.", "discount(\"a\".toDouble())"],
    "discount(5)": ["This is an Int, but 'price' is a Double.", "discount(5.0)"],
    "Customer(null, 3, null)": ["This can't be null, as 'name' is a String."],
  });
  checkFine("discount(percent = 3, price = 1.0)", "c.copy(age = 4)", "Customer(\"Ann\", 3, null)");
});

test("wrong types", () => {
  check({
    "val n: Int = \"5\"\nprintln(n)": ["This is a String, but 'n' is an Int.", "val n: Int = \"5\".toInt()\nprintln(n)"],
    "val s: String = c.age + 1\nprintln(s)": ["This is an Int, but 's' is a String.", "val s: String = (c.age + 1).toString()\nprintln(s)"],
    "val s: String = null\nprintln(s)": ["This can't be null, as 's' is a String.", "val s: String? = null\nprintln(s)"],
    "val s: String = c.email\nprintln(s)": ["This may be null, but 's' is a String, which can't be.", "val s: String = c.email!!\nprintln(s)"],
  });
  checkFine("val a: Long = 5\nval b: Byte = -1\nval d: Any = 1\nval e: Comparable<Int> = 1\nval f: Double? = 1.0\nprintln(\"$a$b$d$e$f\")", "val s: CharSequence = \"\"\nprintln(s)");
  const wrong = "package shop\nfun size(): Int = \"big\"\nfun name(): String { return 5 }";
  assert.deepEqual(problems(wrong).map((p) => p.message), ["This is a String, but what 'size' returns is an Int.", "This is an Int, but what this function returns is a String."]);
});

test("what's never used", () => {
  const source = "package shop\nimport tools.Hammer\nimport tools.hit\nfun f() { val spare = 1; hit(2) }";
  const found = problems(source);
  assert.deepEqual(found.map((p) => [p.message, p.severity]), [["This import isn't used.", "unused"], ["'spare' is never used.", "unused"]]);
  assert.equal(applied(source, found[0]), source.replace("import tools.Hammer\n", ""));
});

test("misspelled imports", () => {
  const source = "import tools.Hamer\nfun f() { Hamer() }";
  assert.equal(problems(source)[0].message, "tools has nothing called 'Hamer'. Did you mean 'Hammer'?");
});

test("copes with a when that has only been started", () => {
  assert.deepEqual(errors("val x = when (c) { }\nprintln(x)"), []);
});

test("finds the closest names", () => {
  assert.deepEqual(closest("lenght", ["length", "height", "last"]), ["length"]);
  assert.deepEqual(closest("ab", ["ac"]), []);
  assert.deepEqual(closest("Println", ["println", "print"]), ["println"]);
});
