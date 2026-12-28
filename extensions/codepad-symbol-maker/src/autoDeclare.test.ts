import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { declarationFor, filledInToRemove, type RuleSetAutoDeclare } from "./autoDeclare";

const rulesDir = path.join(__dirname, "..", "..", "codepad-rules");
const rulesFor = (languageId: string) =>
  (JSON.parse(fs.readFileSync(path.join(rulesDir, `${languageId}.json`), "utf8")) as { autoDeclare: RuleSetAutoDeclare }).autoDeclare;

const declare = (languageId: string, before: string) => declarationFor(rulesFor(languageId), languageId, before);

/** Types text one character at a time, the way the editor calls these functions, and returns what's in the file. */
function type(languageId: string, text: string, start = ""): string {
  let before = start;
  let rest = "";
  for (const char of text) {
    const insertsName = rest !== "" && before.endsWith("\0");
    before = (insertsName ? before.slice(0, -1) : before) + char;
    const declaration = char === " " ? declare(languageId, before) : undefined;
    if (declaration !== undefined) {
      const plain = declaration.replace(/\$\{1:\w+\}/, "\0").replace(/\$\d|\$\{\d:?(\w*)\}/g, "$1").replace(/\t/g, "    ");
      before += "\0"; // The name is selected, so typing replaces it.
      rest = plain.slice(1);
    } else if (rest !== "") {
      rest = rest.slice(filledInToRemove(rest, char, before.slice(before.lastIndexOf("\n") + 1)));
    }
  }
  return before.replace("\0", "name") + rest;
}

test("every language fills in its own kind of declaration", () => {
  assert.equal(type("kotlin", "var "), "var name = ");
  assert.equal(type("kotlin", "    private fun jump"), "    private fun jump() {\n    \n}");
  assert.equal(type("java", "public class Hero"), "public class Hero {\n    \n}");
  assert.equal(type("csharp", "var "), "var name = ;");
  assert.equal(type("cpp", "enum class Kind"), "enum class Kind {\n    \n};");
  assert.equal(type("c", "static int total"), "static int total;");
  assert.equal(type("gdscript", "@export var speed"), "@export var speed = ");
  assert.equal(type("lua", "local score"), "local score = ");
  assert.equal(type("lua", "local function run"), "local function run()\n    \nend");
  assert.equal(type("python", "class Hero"), "class Hero:\n    ");
});

test("a Python function inside a class gets self", () => {
  assert.equal(type("python", "    def jump", "class Hero:\n    hp = 1\n\n"), "class Hero:\n    hp = 1\n\n    def jump(self):\n    ");
  assert.equal(type("python", "    def jump", "class Hero:\n    pass\nif x:\n"), "class Hero:\n    pass\nif x:\n    def jump():\n    ");
});

test("typing the whole declaration gives exactly that", () => {
  const typed: [string, string][] = [
    ["kotlin", "var score = 5"],
    ["kotlin", "var score: Int = 5"],
    ["kotlin", "val score by lazy"],
    ["kotlin", "fun add(a: Int, b: Int = 2): Int {\n    \n}"],
    ["kotlin", "fun one() = 1"],
    ["kotlin", "class Hero(val hp: Int = 3) : Unit() {\n    \n}"],
    ["java", "int total = 5;"],
    ["java", "int total() { return 1; }"],
    ["java", "var total = 5;"],
    ["csharp", "public int Hp { get; set; }"],
    ["cpp", "void run();"],
    ["cpp", "class Later;"],
    ["cpp", "auto x = 5;"],
    ["c", "struct point p;"],
    ["c", "int main(void) {"],
    ["lua", "local a, b = 1, 2"],
    ["lua", "local function run()\n    \nend"],
    ["python", "def run(a, b=2):\n    "],
    ["gdscript", "var speed: float = 2.0"],
  ];
  for (const [languageId, text] of typed) {
    assert.equal(type(languageId, text), text, languageId);
  }
});

test("nothing is filled in inside comments, strings, longer words or other code", () => {
  for (const before of ["// var ", "/* a\nvar ", " * var ", 'print("var ', '"""\nvar ', "variable ", "x var ", "for (var ", "var  ", "var"]) {
    assert.equal(declare("kotlin", before), undefined, before);
  }
  assert.equal(declare("python", '"""\nclass '), undefined);
  assert.equal(declare("python", "# it's\nclass ")?.length! > 0, true);
  assert.equal(declare("lua", "--[[\nlocal "), undefined);
  assert.equal(declare("java", "/* done */\nint ") !== undefined, true);
});

test("every template starts with a name to fill in", () => {
  for (const file of fs.readdirSync(rulesDir).filter((f) => f.endsWith(".json") && f !== "package.json")) {
    const { declarations } = rulesFor(file.slice(0, -5));
    for (const { keywords, template, memberTemplate } of declarations) {
      assert.match(template, /^\$\{1:\w+\}/, `${file}: ${keywords.join(", ")}`);
      assert.match(memberTemplate ?? template, /^\$\{1:\w+\}/);
    }
    const all = declarations.flatMap(({ keywords }) => keywords);
    assert.equal(new Set(all).size, all.length, file);
  }
});
