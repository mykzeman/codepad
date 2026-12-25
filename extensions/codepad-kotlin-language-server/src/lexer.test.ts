import test from "node:test";
import assert from "node:assert/strict";
import { readString, tokenize } from "./lexer";

const texts = (source: string) => tokenize(source).map((t) => t.text);

test("splits identifiers, keywords, numbers and operators", () => {
  assert.deepEqual(texts("val x = 1..10"), ["val", "x", "=", "1", "..", "10"]);
  assert.deepEqual(texts("0xFFu 1_000L 1.5e-3f .5"), ["0xFFu", "1_000L", "1.5e-3f", ".5"]);
  assert.deepEqual(texts("a?.b ?: c!!"), ["a", "?.", "b", "?:", "c", "!!"]);
  assert.deepEqual(tokenize("fun data").map((t) => t.kind), ["keyword", "identifier"]);
});

test("block comments nest", () => {
  assert.deepEqual(texts("a /* x /* y */ z */ b // c\nd"), ["a", "b", "d"]);
});

test("records whether a newline came before each token", () => {
  assert.deepEqual(tokenize("a b\nc /*\n*/ d").map((t) => t.newlineBefore), [false, false, true, true]);
});

test("strings are single tokens, including nested templates", () => {
  assert.deepEqual(texts('"a ${ f("}") { "${x}" } } b" c'), ['"a ${ f("}") { "${x}" } } b"', "c"]);
  assert.deepEqual(texts('"\\"" c'), ['"\\""', "c"]);
  assert.deepEqual(texts('"""a "b"\n${"}"} """" c'), ['"""a "b"\n${"}"} """"', "c"]);
  assert.deepEqual(texts('"${xs.map {\n it }}" c'), ['"${xs.map {\n it }}"', "c"]);
});

test("backticked names and character literals", () => {
  assert.deepEqual(texts("`my name` '\"' '\\'' '\\u0041'"), ["`my name`", "'\"'", "'\\''", "'\\u0041'"]);
});

test("an unterminated string or template stops at the end of its line", () => {
  assert.deepEqual(texts('val a = "oops\nval b'), ["val", "a", "=", '"oops', "val", "b"]);
  assert.deepEqual(texts('val a = "${oops\nval b'), ["val", "a", "=", '"${oops', "val", "b"]);
  assert.deepEqual(texts('f { "${oops\n}\nval b'), ["f", "{", '"${oops', "}", "val", "b"]);
  assert.deepEqual(texts('"a\\\nb'), ['"a\\', "b"]);
});

test("many nested unterminated templates stay fast", () => {
  const started = performance.now();
  tokenize('"${\n'.repeat(500));
  assert.ok(performance.now() - started < 2000);
});

test("a string with several dollars takes that many to start a template", () => {
  assert.deepEqual(texts('$$"${" $$"$${"}"}" c'), ['$$"${"', '$$"$${"}"}"', "c"]);
});

test("reads the templates and escapes in a string", () => {
  const source = 'x "a $b \\q ${c}"';
  const { closed, templates, badEscapes } = readString(source, 2);
  assert.equal(closed, true);
  assert.deepEqual(templates.map((t) => source.slice(t.codeStart, t.codeEnd)), ["b", "c"]);
  assert.deepEqual(badEscapes, [source.indexOf("\\")]);
});
