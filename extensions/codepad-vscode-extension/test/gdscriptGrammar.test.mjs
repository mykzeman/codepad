import test from "node:test";
import { checker, loadGrammar } from "./grammar.mjs";

const check = checker(await loadGrammar("gdscript"));

test("declarations", () => {
  check("class_name Hero extends CharacterBody2D",
    ["class_name", "storage.type"], ["Hero", "entity.name.type"], ["extends", "storage.modifier"], ["CharacterBody2D", "entity.other.inherited-class"]);
  check("static func make(count: int = 1) -> Hero:",
    ["static", "storage.modifier"], ["func", "storage.type.function"], ["make", "entity.name.function"], ["count", "variable"],
    ["int", "support.type"], ["1", "constant.numeric"], ["->", "keyword.operator"], ["Hero", "entity.name.type"]);
  check("@export_range(0, 10) var speed := 1.5",
    ["@export_range", "entity.name.function.decorator"], ["var", "storage.type"], ["speed", "variable"], [":=", "keyword.operator"], ["1.5", "constant.numeric"]);
  check("signal died(reason)", ["signal", "storage.type"], ["died", "entity.name.function"]);
  check("const MAX = 5", ["const", "storage.type"], ["MAX", "variable.other.constant"]);
  check("var f = func(x): return x", ["func", "storage.type.function"], ["x", "variable"], ["return", "keyword.control"]);
});

test("node paths, but not the modulo operator", () => {
  check("@onready var a = $Body/Sprite2D", ["$Body/Sprite2D", "variable.other.node-path"]);
  check("var a = %Score", ["%Score", "variable.other.node-path"]);
  check("%Score.show()", ["%Score", "variable.other.node-path"], ["show", "entity.name.function"]);
  check("a % b", ["%", "keyword.operator"], ["b", "variable"]);
  check("a %b", ["%", "keyword.operator"], ["b", "variable"]);
});

test("strings and comments", () => {
  check('var a = "x\\n %d" % b # note', ["x", "string"], ["\\n", "constant.character.escape"], ["%d", "constant.other.placeholder"],
    ["%", "keyword.operator"], ["b", "variable"], ["# note", "comment"]);
  check('&"idle" + b', ["idle", "string"], ["b", "variable"]);
  check('"""a "b"\nfunc c""" + d', ["func c", "string"], ["d", "variable"]);
  check('r"\\d" + b', ['r"\\d"', "string"], ["b", "variable"]);
  check('var a = "oops\nvar b', ["oops", "string"], ["var", "storage.type"]);
});

test("keywords, constants and numbers", () => {
  check("if not a is Node and b == null: return self",
    ["if", "keyword.control"], ["not", "keyword.operator"], ["is", "keyword.operator"], ["Node", "entity.name.type"],
    ["null", "constant.language"], ["return", "keyword.control"], ["self", "variable.language"]);
  for (const n of ["0xFF", "0b101", "1_000", "1.5e-3", ".5"]) {
    check(`x = ${n}`, [n, "constant.numeric"]);
  }
});
