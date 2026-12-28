import test from "node:test";
import assert from "node:assert/strict";
import { listProjectSymbols, locateName, searchProjectSymbols } from "./projectSymbols";

const SYMBOLS = [
  ...listProjectSymbols(
    [
      {
        name: "Player",
        kind: "Class",
        line: 0,
        children: [
          { name: "health", kind: "Field", line: 1 },
          { name: "heal", kind: "Method", line: 2, children: [{ name: "healedBy", kind: "Variable", line: 3 }] },
        ],
      },
      { name: "items.map() callback", kind: "Function", children: [{ name: "local", kind: "Constant" }] },
    ],
    "src/player.ts",
  ),
  ...listProjectSymbols([{ name: "selfHeal", kind: "Function", line: 4 }], "src/game.ts"),
];
const names = (search: Parameters<typeof searchProjectSymbols>[1], limit = 10) =>
  searchProjectSymbols(SYMBOLS, search, limit).matches.map((s) => s.name);

test("members are listed with their class, but locals and unnamed functions aren't listed", () => {
  assert.deepEqual(SYMBOLS.map((s) => [s.name, s.group, s.container, s.file, s.line]), [
    ["Player", "types", undefined, "src/player.ts", 0],
    ["health", "variables", "Player", "src/player.ts", 1],
    ["heal", "functions", "Player", "src/player.ts", 2],
    ["selfHeal", "functions", undefined, "src/game.ts", 4],
  ]);
});

test("searching finds any part of a name, with those that start with it first", () => {
  assert.deepEqual(names({}), ["heal", "health", "Player", "selfHeal"]);
  assert.deepEqual(names({ text: "HEAL" }), ["heal", "health", "selfHeal"]);
  assert.deepEqual(names({ text: "heal", group: "functions" }), ["heal", "selfHeal"]);
  assert.deepEqual(names({ text: "heal" }, 1), ["heal"]);
  assert.deepEqual(names({ text: "zzz" }), []);
});

test("a search counts every group, and says which letters can come next", () => {
  const result = searchProjectSymbols(SYMBOLS, { text: "heal", group: "variables" }, 1);
  assert.deepEqual(result.counts, { functions: 2, types: 0, variables: 1, other: 0 });
  assert.equal(result.total, 1);
  assert.deepEqual(result.next, ["t"]);
  assert.deepEqual([...searchProjectSymbols(SYMBOLS, { text: "l" }, 1).next].sort(), ["a", "f", "t"]);
});

test("a symbol is found again after its file was edited", () => {
  const lines = ["runner()", "", "void run() {", "}", "run();"];
  assert.deepEqual(locateName(lines, "run", 2), { line: 2, character: 5 });
  assert.deepEqual(locateName(lines, "run", 1), { line: 2, character: 5 });
  assert.deepEqual(locateName(lines, "run(String)", 3), { line: 2, character: 5 });
  assert.equal(locateName(lines, "gone", 2), undefined);
});
