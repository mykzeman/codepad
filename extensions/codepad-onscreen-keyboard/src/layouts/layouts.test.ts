import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { QWERTY_ROWS, QWERTY_NAV_ROWS, QWERTY_ARROW_ROWS } from "./qwerty";
import { OPERATOR_ROWS, operatorRows } from "./mathLogic";
import { MISC_ROWS } from "./misc";
import { REFERENCE_ROWS } from "./references";
import { CONSOLE_ROWS, CONSOLE_NAV_ROWS } from "./console";
import type { KeyDefinition } from "../keyDefinition";

function flatten(rows: readonly (readonly KeyDefinition[])[]): KeyDefinition[] {
  return rows.flat();
}

function assertUniqueIds(keys: readonly KeyDefinition[], where: string) {
  const ids = keys.map((k) => k.id);
  assert.equal(new Set(ids).size, ids.length, `${where}: expected all key ids to be unique, got [${ids.join(", ")}]`);
}

test("QWERTY_ROWS has unique ids and a full alphabet", () => {
  const keys = flatten(QWERTY_ROWS);
  assertUniqueIds(keys, "QWERTY_ROWS");

  const letters = "abcdefghijklmnopqrstuvwxyz".split("");
  for (const letter of letters) {
    assert.ok(keys.some((k) => k.id === letter && k.kind === "character"), `expected a character key for "${letter}"`);
  }
});

test("QWERTY_ROWS + QWERTY_NAV_ROWS + QWERTY_ARROW_ROWS have no id collisions when shown together", () => {
  const allKeys = [...flatten(QWERTY_ROWS), ...flatten(QWERTY_NAV_ROWS), ...flatten(QWERTY_ARROW_ROWS)];
  assertUniqueIds(allKeys, "combined QWERTY panel");
});

test("QWERTY_NAV_ROWS and QWERTY_ARROW_ROWS keys are all commands or spacers", () => {
  for (const key of [...flatten(QWERTY_NAV_ROWS), ...flatten(QWERTY_ARROW_ROWS)]) {
    assert.ok(key.kind === "command" || key.kind === "spacer", `expected "${key.id}" to be a command or spacer, got "${key.kind}"`);
    if (key.kind === "command") {
      assert.ok(key.commandId.length > 0, `expected "${key.id}" to have a non-empty commandId`);
    }
  }
});

test("OPERATOR_ROWS are all literal keys with unique ids", () => {
  const keys = flatten(OPERATOR_ROWS);
  assertUniqueIds(keys, "OPERATOR_ROWS");
  for (const key of keys) {
    assert.equal(key.kind, "literal");
  }
});

test("operatorRows() swaps in a language's own operators and adds the rest", () => {
  assert.deepEqual(operatorRows(), OPERATOR_ROWS);

  const rules = path.join(__dirname, "..", "..", "..", "codepad-rules", "python.json");
  const rows = operatorRows(JSON.parse(fs.readFileSync(rules, "utf8")));
  const keys = flatten(rows);
  assertUniqueIds(keys, "Python's operators");
  const texts = keys.map((key) => (key.kind === "literal" ? key.text : undefined));
  assert.ok(texts.includes(" and ") && texts.includes("**") && texts.includes("=="));
  assert.ok(!texts.includes("&&") && !texts.includes("||") && !texts.includes("!"));
  assert.equal(keys.find((key) => key.kind !== "spacer" && key.id === "and")?.id, "and");
  assert.ok(rows.every((row) => row.length <= 5));
});

for (const [name, rows] of Object.entries({ MISC_ROWS, REFERENCE_ROWS })) {
  test(`${name} are all command keys with unique ids and non-empty commandIds`, () => {
    const keys = flatten(rows);
    assertUniqueIds(keys, name);
    for (const key of keys) {
      assert.equal(key.kind, "command");
      if (key.kind === "command") {
        assert.ok(key.commandId.length > 0, `expected "${key.id}" to have a non-empty commandId`);
      }
    }
  });
}

test("the console types what QWERTY does, but sends control characters instead of editor commands", () => {
  const keys = [...flatten(CONSOLE_ROWS), ...flatten(CONSOLE_NAV_ROWS)];
  assertUniqueIds(keys, "combined console panel");
  assert.deepEqual(
    keys.filter((key) => key.kind === "character"),
    flatten(QWERTY_ROWS).filter((key) => key.kind === "character"),
  );
  for (const key of keys) {
    if (key.kind === "command") {
      assert.match(key.commandId, /^workbench\.action\.terminal\./, `"${key.id}" would act on the editor`);
    }
  }
  const text = (id: string) => keys.find((key) => key.id === id && key.kind === "literal");
  assert.deepEqual(["enter", "backspace", "stop"].map((id) => (text(id) as { text: string }).text), ["\r", "\x7f", "\x03"]);
});

test("every console row fits next to the arrows", () => {
  const width = (row: readonly KeyDefinition[]) => row.reduce((units, key) => units + key.width, 0);
  for (const row of CONSOLE_ROWS) {
    assert.ok(width(row) <= 15);
  }
  for (const row of CONSOLE_NAV_ROWS) {
    assert.equal(width(row), 6);
  }
});
