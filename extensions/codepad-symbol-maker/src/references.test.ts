import test from "node:test";
import assert from "node:assert/strict";
import { referenceCandidates } from "./references";
import { SymbolRegistry } from "./registry";

function registered(...names: string[]) {
  const registry = new SymbolRegistry();
  return names.map((name) =>
    registry.register({ name, kindId: "variable", languageId: "kotlin", type: "Int", scope: "/a.kt", declaration: "" }),
  );
}

test("lists file symbols in source order, members after their container", () => {
  const candidates = referenceCandidates(
    [
      { name: "Greeter", kind: "Class", detail: "(val name: String)", children: [{ name: "greet", kind: "Method", detail: "(): String" }] },
      { name: "main", kind: "Function", detail: "" },
    ],
    [],
  );
  assert.deepEqual(candidates, [
    { name: "Greeter", kind: "Class", detail: "(val name: String)", container: undefined },
    { name: "greet", kind: "Method", detail: "(): String", container: "Greeter" },
    { name: "main", kind: "Function", detail: undefined, container: undefined },
  ]);
});

test("adds wizard symbols the file doesn't already list, after the file's own", () => {
  const candidates = referenceCandidates([{ name: "count", kind: "Property" }], registered("count", "local", "local"));
  assert.deepEqual(candidates.map((c) => [c.name, c.kind]), [["count", "Property"], ["local", "variable"]]);
});

test("locals come first and hide the top-level symbols they shadow", () => {
  const candidates = referenceCandidates(
    [{ name: "x", kind: "Property" }, { name: "A", kind: "Class", children: [{ name: "x", kind: "Property" }] }],
    registered("x", "y"),
    [{ name: "x", kind: "Parameter", detail: ": Int" }],
  );
  assert.deepEqual(candidates.map((c) => [c.name, c.kind, c.container]), [
    ["x", "Parameter", undefined],
    ["A", "Class", undefined],
    ["x", "Property", "A"],
    ["y", "variable", undefined],
  ]);
});

test("works from wizard symbols alone", () => {
  assert.deepEqual(referenceCandidates([], registered("x")).map((c) => c.name), ["x"]);
});

test("lists overloads once, but keeps same-named members of different classes", () => {
  const run = { name: "run", kind: "Method" };
  const candidates = referenceCandidates(
    [{ name: "A", kind: "Class", children: [run, run] }, { name: "B", kind: "Class", children: [run] }],
    [],
  );
  assert.deepEqual(candidates.map((c) => [c.name, c.container]), [["A", undefined], ["run", "A"], ["B", undefined], ["run", "B"]]);
});

test("offers only names that can be inserted", () => {
  const candidates = referenceCandidates(
    [
      { name: "constructor", kind: "Constructor" },
      { name: "greet(String)", kind: "Method" },
      { name: "`adds (twice)`", kind: "Function" },
    ],
    [],
  );
  assert.deepEqual(candidates.map((c) => c.name), ["greet", "`adds (twice)`"]);
});
