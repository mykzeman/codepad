import test from "node:test";
import assert from "node:assert/strict";
import { loadKotlinGrammar, tokenizeText } from "./grammar.mjs";

const grammar = await loadKotlinGrammar();

/** Asserts the innermost scope of each listed piece of text, in order of appearance. */
function check(source, ...expected) {
  const tokens = tokenizeText(grammar, source).filter((t) => t.text.trim());
  let from = 0;
  for (const [text, scope] of expected) {
    const index = tokens.findIndex((t, i) => i >= from && t.text.trim() === text);
    assert.notEqual(index, -1, `no token "${text}" in ${JSON.stringify(tokens.slice(from).map((t) => t.text))}`);
    const actual = tokens[index].scopes.at(-1);
    assert.ok(actual.startsWith(scope), `"${text}" is ${actual}, expected ${scope}`);
    from = index + 1;
  }
}

test("declarations", () => {
  check("private data class User(val name: String) : Base()",
    ["private", "storage.modifier"], ["data", "storage.modifier"], ["class", "storage.type.class"],
    ["User", "entity.name.type.class"], ["val", "storage.type"], ["name", "variable"], ["String", "entity.name.type"]);
  check("fun <T : Any> List<T>.firstOf(count: Int): T = get(0)",
    ["fun", "storage.type.function"], ["T", "entity.name.type"], ["List", "entity.name.type"],
    ["firstOf", "entity.name.function"], ["count", "variable"], ["get", "entity.name.function"], ["0", "constant.numeric"]);
  check("companion object {}", ["companion", "storage.modifier"], ["object", "storage.type"]);
  check("fun interface Action", ["fun", "storage.type"], ["interface", "storage.type"], ["Action", "entity.name.type"]);
  check("fun `has spaces`() {}", ["`has spaces`", "entity.name.function"]);
});

test("package and import paths are never keywords", () => {
  check("package com.value.data", ["package", "keyword"], ["value", "entity.name.namespace"], ["data", "entity.name.namespace"]);
  check("import a.b.Foo as Bar", ["import", "keyword"], ["Foo", "entity.name.type"], ["as", "keyword"], ["Bar", "entity.name.type"]);
});

test("soft keywords are only keywords where they act as one", () => {
  check("val data = value + open", ["data", "variable"], ["value", "variable"], ["open", "variable"]);
  check("for (value in data) by(init)", ["value", "variable"], ["in", "keyword"], ["data", "variable"], ["by", "entity.name.function"], ["init", "variable"]);
  check("val x by lazy { 1 }", ["by", "keyword"], ["lazy", "entity.name.function"]);
  check("val x: Int\n  get() = 1\n  private set", ["get", "storage.type"], ["private", "storage.modifier"], ["set", "storage.type"]);
  check("map.get(1)", ["get", "entity.name.function"]);
});

test("keywords, constants and operators", () => {
  check("if (x !is Foo && y as? Bar != null) return@loop this",
    ["if", "keyword.control"], ["!is", "keyword.operator"], ["&&", "keyword.operator"], ["as?", "keyword.operator"],
    ["null", "constant.language"], ["return", "keyword.control"], ["@loop", "entity.name.label"], ["this", "variable.language"]);
  check("Foo::class", ["Foo", "entity.name.type"], ["class", "storage.type"]);
  check("MAX_SIZE", ["MAX_SIZE", "variable.other.constant"]);
});

test("annotations", () => {
  check('@file:JvmName("A")', ["file", "keyword"], ["JvmName", "entity.name.type.annotation"], ["A", "string"]);
});

test("numbers", () => {
  for (const n of ["0xFFu", "0b1010", "1_000L", "1.5e-3f", ".5", "10f", "1e10"]) {
    check(`x = ${n}`, [n, "constant.numeric"]);
  }
  check("1..10", ["1", "constant.numeric"], ["..", "keyword.operator"], ["10", "constant.numeric"]);
});

test("comments nest", () => {
  check("/* a /* b */ c */ val x", ["c", "comment"], ["val", "storage.type"]);
  check("/** @param x */ val y // z", ["@param", "keyword.other.documentation"], ["val", "storage.type"], ["// z", "comment.line"]);
  check("/**/ val x", ["val", "storage.type"]);
});

test("strings and templates", () => {
  check('"a\\n $name ${if (b) "x}" else { c }} d" + e',
    ["a", "string"], ["\\n", "constant.character.escape"], ["name", "variable"], ["if", "keyword.control"], ["x}", "string"],
    ["else", "keyword.control"], ["c", "variable"], ["d", "string"], ["e", "variable"]);
  check('"""a "b"\n c\\n """" + e', ["c\\n", "string"], ["e", "variable"]);
  check("'\"' + '\\'' + e", ["\\'", "constant.character.escape"], ["e", "variable"]);
});

test("an unterminated string ends with its line", () => {
  check('val a = "oops\nval b', ["oops", "string"], ["val", "storage.type"]);
});
