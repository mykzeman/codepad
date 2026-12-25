import test from "node:test";
import assert from "node:assert/strict";
import { pickSuggestions, type SuggestionCandidate } from "./suggestions";

function candidate(label: string, typed: string, extra: Partial<SuggestionCandidate> = {}): SuggestionCandidate {
  return { label, insertText: label, typed, isPlainWord: false, ...extra };
}

const pick = (candidates: SuggestionCandidate[], limit = 6) => pickSuggestions(candidates, limit).map((c) => c.label);

test("ranks exact-case prefixes, then other prefixes, then matches further in", () => {
  const labels = ["myName", "Name", "names", "other"];
  assert.deepEqual(pick(labels.map((l) => candidate(l, "na"))), ["names", "Name", "myName"]);
});

test("orders equal matches by sortText before label", () => {
  assert.deepEqual(pick([candidate("na1", "na", { sortText: "z" }), candidate("na2", "na", { sortText: "a" })]), ["na2", "na1"]);
});

test("matches on filterText when there is one", () => {
  assert.deepEqual(pick([candidate("• name", "na", { filterText: "name" }), candidate("name", "na", { filterText: "x" })]), ["• name"]);
});

test("leaves out what is already typed in full", () => {
  assert.deepEqual(pick([candidate("name", "name"), candidate("names", "name")]), ["names"]);
});

test("keeps a fully typed name that would insert more than itself", () => {
  assert.deepEqual(pick([candidate("print", "print", { insertText: "print($0)" })]), ["print"]);
});

test("with nothing typed, offers members but not every word in the file", () => {
  assert.deepEqual(pick([candidate("length", ""), candidate("word", "", { isPlainWord: true })]), ["length"]);
});

test("gives overloads one button, and stops at the limit", () => {
  assert.deepEqual(pick([candidate("a1", "a"), candidate("a1", "a"), candidate("a2", "a"), candidate("a3", "a")], 2), ["a1", "a2"]);
});
