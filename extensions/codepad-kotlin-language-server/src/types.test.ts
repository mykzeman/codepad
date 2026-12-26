import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { completionsAt } from "./completion";
import { FileModel } from "./fileModel";
import { callHintsAt, documentationOf, hoverAt, withArgument } from "./hover";
import { definitionsAt } from "./navigation";
import { parseKotlin } from "./parser";
import { Project } from "./project";
import { readSourceFile } from "./symbols";

const folder = path.join(__dirname, "..", "stdlib");
const library = readdirSync(folder).filter((name) => name.endsWith(".kt")).map((name) => {
  const source = readFileSync(path.join(folder, name), "utf8");
  return readSourceFile(name, source, parseKotlin(source).file, { isLibrary: true });
});

function projectOf(files: Record<string, string> = {}): Project {
  const project = new Project((p, uri) => (files[uri] === undefined ? undefined : new FileModel(p, uri, files[uri])));
  library.forEach((file) => project.set(file));
  Object.entries(files).forEach(([uri, source]) => project.set(readSourceFile(uri, source, parseKotlin(source).file)));
  return project;
}
const shared = projectOf();

const SHOP = `
data class Customer(val name: String, var age: Int, val email: String?) { fun greet() = "Hi " + name }
enum class Size { SMALL, LARGE; val label = name.lowercase() }
sealed interface Shape
class Circle(val radius: Double) : Shape
class Box<T>(val item: T) { fun get2() = item to item }
sealed interface Result2<T>; class Ok<T>(val value: T) : Result2<T>
open class Animal; class Dog : Animal() { fun bark() {} }; class Cat : Animal()
fun <T> twice(value: T, change: (T) -> T): T = change(change(value))
`;

/** The type of `x` once `code` has been put in a function. */
function typeOfX(code: string, project = shared): string {
  const source = `${SHOP}\nfun test(c: Customer, maybe: Customer?, any: Any, shape: Shape, names: List<String>) {\n${code}\n}`;
  const model = new FileModel(project, "main", source);
  const symbol = model.declared.findLast((s) => s.name === "x");
  assert.ok(symbol, `no x in ${code}`);
  return model.types.show(model.typeOfSymbol(symbol)) ?? "unknown";
}

function check(cases: Record<string, string>): void {
  const found = Object.fromEntries(Object.keys(cases).map((code) => [code, typeOfX(code)]));
  assert.deepEqual(found, cases);
}

test("types of literals and operators", () => {
  check({
    "val x = 1": "Int",
    "val x = 1L": "Long",
    "val x = 3_000_000_000": "Long",
    "val x = 0xFF": "Int",
    "val x = 1u": "UInt",
    "val x = 1.5": "Double",
    "val x = 1.5f": "Float",
    "val x = 'a'": "Char",
    'val x = "a$c"': "String",
    "val x = null": "Nothing?",
    "val x = 1 + 2": "Int",
    "val x = 1 + 2.0": "Double",
    "val x = 1 + 2L": "Long",
    'val x = "a" + 1': "String",
    "val x = 1 < 2 && true": "Boolean",
    "val x = !true": "Boolean",
    "val x = -1.5": "Double",
    "val x = 1..5": "IntRange",
    "val x = 1 to c": "Pair<Int, Customer>",
    "val x = maybe ?: c": "Customer",
    "val x = maybe?.name ?: return": "String",
    "val x = any as String": "String",
    "val x = any as? String": "String?",
    "val x = any is String": "Boolean",
    "val x = maybe!!": "Customer",
  });
});

test("types of members and calls", () => {
  check({
    "val x = c.name": "String",
    "val x = maybe?.name": "String?",
    "val x = c.email": "String?",
    "val x = c.name.length": "Int",
    "val x = c.greet()": "String",
    "val x = c.copy(age = 3)": "Customer",
    "val x = Size.SMALL": "Size",
    "val x = Size.SMALL.label": "String",
    "val x = Size.entries": "EnumEntries<Size>",
    "val x = Size.entries.first()": "Size",
    'val x = Size.valueOf("SMALL")': "Size",
    "val x = Size.values()": "Array<Size>",
    "val x = Size.SMALL.ordinal": "Int",
    "val x = Box(1)": "Box<Int>",
    "val x = Box(1).item": "Int",
    "val x = Box(c).get2().first.name": "String",
    "val x = Box<Any>(1)": "Box<Any>",
    "val x = Customer::name": "(Customer) -> String",
    "val x = readln().toInt()": "Int",
    "val x = StringBuilder().append(1).toString()": "String",
    "val x = if (c.age > 1) 1 else 2": "Int",
    "val x = if (c.age > 1) c else null": "Customer?",
    "val x = if (c.age > 1) Dog() else Cat()": "Animal",
    'val x = when (c.age) { 1 -> "a"; else -> "b" }': "String",
    "val x = when { c.age > 1 -> 1; else -> throw Exception() }": "Int",
    "val x = try { 1 } catch (e: Exception) { null }": "Int?",
    "val x = object : Shape {}": "Shape",
    "val x by lazy { c.name }": "String",
    "fun f() = c.age\nval x = f()": "Int",
    "fun loop(n: Int) = loop(n)\nval x = loop(1)": "unknown",
    "val f = { a: Int -> a.toString() }\nval x = f(1)": "String",
    "val f: (Int) -> Customer = { c }\nval x = f(1).name": "String",
  });
});

test("types of collections and lambdas", () => {
  check({
    "val x = listOf(1, 2)": "List<Int>",
    "val x = listOf(1, null)": "List<Int?>",
    'val x = listOf(1, "a")': "List<Comparable<*>>",
    "val x = listOf(1, 2.0)": "List<Number>",
    "val x = setOf(c)": "Set<Customer>",
    "val x = listOf(Dog(), Cat())": "List<Animal>",
    "val x = emptyList<String>()": "List<String>",
    "val x = mutableListOf<Customer>()": "MutableList<Customer>",
    "val x = mapOf(1 to c)": "Map<Int, Customer>",
    'val x = mapOf("a" to 1)["a"]': "Int?",
    "val x = names[0]": "String",
    "val x = names.first().length": "Int",
    "val x = names.firstOrNull()": "String?",
    "val x = names.map { it.length }": "List<Int>",
    "val x = names.map { name -> c }.first().age": "Int",
    "val x = names.filter { it.isNotEmpty() }": "List<String>",
    "val x = names.associateWith { it.length }": "Map<String, Int>",
    "val x = names.associate { it to it.length }": "Map<String, Int>",
    "val x = names.groupBy { it.length }": "Map<Int, List<String>>",
    "val x = names.groupBy { it.length }.map { (size, all) -> all.first() }": "List<String>",
    "val x = names.sortedBy { it.length }.take(2)": "List<String>",
    "val x = names.joinToString { it.uppercase() }": "String",
    "val x = names.fold(0) { sum, name -> sum + name.length }": "Int",
    "val x = names.withIndex().map { it.index }": "List<Int>",
    "val x = names.zip(listOf(1))": "List<Pair<String, Int>>",
    "val x = names.toMutableList()": "MutableList<String>",
    "val x = names + c.name": "List<String>",
    "val x = names.asSequence().map { it.length }.toList()": "List<Int>",
    "val x = names.mapIndexed { i, s -> s to i }": "List<Pair<String, Int>>",
    "val x = names.maxByOrNull { it.length }": "String?",
    "val x = names.sumOf { it.length }": "Int",
    "val x = (1..3).map { it * 2.0 }": "List<Double>",
    "val x = (1..3).toList()": "List<Int>",
    "val x = arrayOf(1, 2).map { it }": "List<Int>",
    "val x = intArrayOf(1, 2).first()": "Int",
    "val x = names.map(String::length)": "List<Int>",
    "val x = names.mapNotNull { it.toIntOrNull() }": "List<Int>",
    "val x = names.flatMap { listOf(it.length) }": "List<Int>",
    "val x = listOf(any).filterIsInstance<String>()": "List<String>",
    'val x = c.name.split(",")': "List<String>",
    "val x = buildList<Int> { add(1) }": "List<Int>",
    "val x = twice(3) { it + 1 }": "Int",
    "for (x in names) {}": "String",
    "for (x in 1..3) {}": "Int",
    'for (x in "abc") {}': "Char",
    "for ((i, x) in names.withIndex()) {}": "String",
    "for ((k, x) in mapOf(1 to c)) {}": "Customer",
    "val (n, x) = c": "Int",
    "names.forEachIndexed { i, x -> }": "String",
  });
});

test("types from scope functions and checks", () => {
  check({
    "val x = c.let { it.age }": "Int",
    "val x = maybe?.let { it.age }": "Int?",
    "val x = c.apply { age = 3 }": "Customer",
    "val x = c.also { println(it) }": "Customer",
    "val x = c.run { age }": "Int",
    "val x = with(c) { name }": "String",
    "val x = c.takeIf { it.age > 1 }": "Customer?",
    "val x = c.run { this }": "Customer",
    "if (shape is Circle) { val x = shape.radius }": "Double",
    "if (shape !is Circle) return\nval x = shape.radius": "Double",
    "if (shape !is Circle) { } else { val x = shape.radius }": "Double",
    "val x = if (any is String && any.length > 1) any else null": "String?",
    "val x = when (shape) { is Circle -> shape.radius }": "Double",
    "if (maybe != null) { val x = maybe.age }": "Int",
    "if (maybe == null) return\nval x = maybe": "Customer",
    "if (maybe != null) { }\nval x = maybe": "Customer?",
    "if (any is String) { val any = 1; val x = any }": "Int",
    "class O(val v: Any); val o: Result2<Int> = Ok(1)\nif (o is Ok) { val x = o.value }": "Int",
    "with(names) { val x = mapIndexed { i, s -> s } }": "List<String>",
    "val x = System.currentTimeMillis() / 2": "Long",
    "while (maybe != null) { val x = maybe }": "Customer",
  });
});

test("types across files", () => {
  const project = projectOf({ a: "package a\nval settings = listOf(Setting(1))\nclass Setting(val size: Int) { val double = size * 2 }\nfun String.shout() = uppercase()" });
  const source = 'import a.*\nval x = settings.first().double\nval y = "a".shout()\nval z = settings';
  const model = new FileModel(project, "main", source);
  const types = model.declared.map((s) => model.types.show(model.typeOfSymbol(s)));
  assert.deepEqual(types, ["Int", "String", "List<Setting>"]);
});

test("gives up on types that go round in circles", () => {
  const project = projectOf({ a: "val one = two", b: "val two = one" });
  assert.equal(new FileModel(project, "main", "val x = one").types.show(undefined), undefined);
  const long = `val a0 = 1\n${Array.from({ length: 500 }, (_, i) => `val a${i + 1} = a${i} + 1`).join("\n")}\nclass A : B(); open class B : A()\nval x = A().foo`;
  const model = new FileModel(projectOf(), "main", long);
  model.declared.forEach((s) => model.typeOfSymbol(s));
});

function at(marked: string): { source: string; offset: number } {
  const source = `${SHOP}\n${marked}`;
  const offset = source.lastIndexOf("|");
  return { offset, source: source.slice(0, offset) + source.slice(offset + 1) };
}

function complete(marked: string): string[] {
  const { source, offset } = at(marked);
  return completionsAt(source, offset, { project: shared, uri: "main" }).map((c) => c.label);
}

test("completes what lambdas and checks make known", () => {
  assert.deepEqual(complete("fun f(all: List<Customer>) { all.forEach { it.| } }").slice(0, 3), ["name", "age", "email"]);
  assert.deepEqual(complete("fun f(all: List<Customer>) { all.filter { it.age > 1 }.map { it.name.| } }").includes("uppercase"), true);
  assert.deepEqual(complete("fun f(s: Shape) { if (s is Circle) s.| }")[0], "radius");
  assert.deepEqual(complete("fun f(c: Customer) { c.apply { | } }").slice(0, 3), ["name", "age", "email"]);
  assert.ok(!complete("fun f(c: Customer) { c.apply { | } }").includes("it"));
  assert.ok(complete("fun f(c: Customer) { c.let { | } }").includes("it"));
  assert.ok(!complete("fun f(c: Customer) { c.| }").includes("ifEmpty"));
  assert.deepEqual(complete("fun f(c: Customer) { c.| }").slice(0, 10), ["name", "age", "email", "greet", "copy", "let", "also", "apply", "run", "takeIf"]);
});

test("puts in ?. where something may be null", () => {
  const { source, offset } = at("fun f(c: Customer?, s: String?) { c.| }");
  const found = completionsAt(source, offset, { project: shared, uri: "main" });
  assert.deepEqual(found.find((c) => c.label === "name")?.edits, [{ offset: offset - 1, text: "?" }]);
  const text = at("fun f(c: Customer?, s: String?) { s.| }");
  const ofText = completionsAt(text.source, text.offset, { project: shared, uri: "main" });
  assert.equal(ofText.find((c) => c.label === "isNullOrEmpty")?.edits, undefined);
  const safe = at("fun f(c: Customer?) { c?.| }");
  assert.equal(completionsAt(safe.source, safe.offset, { project: shared, uri: "main" }).find((c) => c.label === "name")?.edits, undefined);
});

function hover(marked: string): string | undefined {
  const { source, offset } = at(marked);
  return hoverAt(new FileModel(shared, "main", source), offset)?.code;
}

test("hover shows declarations", () => {
  assert.equal(hover("fun f(c: Customer) { val n| = c.name }"), "val n: String");
  assert.equal(hover("fun f(c: Customer) { c.a|ge }"), "var Customer.age: Int");
  assert.equal(hover("fun f(c: Customer) { c.gr|eet() }"), "fun Customer.greet(): String");
  assert.equal(hover("fun f(c: Custo|mer) {}"), "data class Customer(name: String, age: Int, email: String?)");
  assert.equal(hover("fun f(a: List<Customer>) { a.map { i|t } }"), "it: Customer");
  assert.equal(hover("fun f() { listOf(1).fil|ter { true } }"), "fun <T> Iterable<T>.filter(predicate: (T) -> Boolean): List<T>");
  assert.equal(hover("fun f(s: Shape) { if (s is Circle) print(|s) }"), "s: Circle");
  assert.equal(hover("fun f() { Size.SMA|LL }"), "enum entry Size.SMALL");
  assert.equal(hover("fun f() { nothing|Known() }"), undefined);
  assert.equal(hover("fun f() { 1 +| 2 }"), undefined);
});

test("reads comments", () => {
  const source = "/** Not this. */\nval a = 1\n\n/**\n * Adds [a] to it.\n *\n * @param b what to add\n * @return the sum\n */\n@Deprecated(\"x\") private fun add(b: Int) = a + b\nfun none() {}";
  const file = readSourceFile("main", source, parseKotlin(source).file);
  assert.deepEqual(file.symbols.map((s) => documentationOf(source, s)), ["Not this.", "Adds `a` to it.\n\n- `b`: what to add\n\n- returns the sum", undefined]);
});

function hints(marked: string): [label: string, current: string | undefined] | undefined {
  const { source, offset } = at(marked);
  const found = callHintsAt(new FileModel(shared, "main", withArgument(source, offset)), offset);
  const hint = found?.hints[found.active];
  const range = hint?.parameters[hint.parameter ?? -1];
  return hint && [hint.label, range && hint.label.slice(...range)];
}

test("shows a call's parameters", () => {
  const customer = "Customer(name: String, age: Int, email: String?)";
  assert.deepEqual(hints("fun f() { Customer(|) }"), [customer, "name: String"]);
  assert.deepEqual(hints("fun f() { Customer(|"), [customer, "name: String"]);
  assert.deepEqual(hints('fun f() { Customer("a", |'), [customer, "age: Int"]);
  assert.deepEqual(hints('fun f() { Customer("a", 1|, null) }'), [customer, "age: Int"]);
  assert.deepEqual(hints('fun f() { Customer("a", email = |) }'), [customer, "email: String?"]);
  assert.deepEqual(hints('fun f() { print(Customer("a", |)) }'), [customer, "age: Int"]);
  assert.deepEqual(hints('fun f() { Customer("a", listOf(|)) }')?.[0].startsWith("listOf("), true);
  assert.deepEqual(hints("fun f() { val g: (Int, String) -> Unit = { a, b -> }; g(1, |) }"), ["g(Int, String): Unit", "String"]);
  assert.deepEqual(hints('fun f() { "abc".substring(1, |) }'), ["substring(startIndex: Int, endIndex: Int): String", "endIndex: Int"]);
  assert.equal(hints('fun f() { Customer("a", 1, null)| }'), undefined);
  assert.equal(hints("fun f() { listOf(1).map { | } }"), undefined);
  assert.equal(hints("fun f() { twice(1, { | }) }"), undefined);
  assert.equal(hints("fun f(|) {}"), undefined);
});

test("never throws, wherever the cursor is", () => {
  const source = `${SHOP}\nfun f(all: List<Customer>, s: Shape) {\n  all.filter { it.age > 1 }.map { (n, a) -> n to a }.toMap()["x"]?.let { it + 1 }\n  when (val c = s) { is Circle -> c.radius; else -> maxOf(1, 2.0) }\n}`;
  for (let offset = 0; offset <= source.length; offset += 3) {
    for (const text of [source, source.slice(0, offset)]) {
      const model = new FileModel(shared, "main", withArgument(text, offset));
      hoverAt(model, offset);
      callHintsAt(model, offset);
      model.declared.forEach((s) => model.typeOfSymbol(s));
    }
  }
});

test("chooses the overload that fits", () => {
  const source = "fun f(a: Int) {}\nfun f(a: String) {}\nfun g(n: List<Int>) { f(\"\"); f(n.first()) }";
  const model = new FileModel(shared, "main", source);
  const lineOf = (text: string) => definitionsAt(model, source.indexOf(text)).map((d) => source.slice(0, d.start).split("\n").length);
  assert.deepEqual([lineOf('f("")'), lineOf("f(n.")], [[2], [1]]);
});
