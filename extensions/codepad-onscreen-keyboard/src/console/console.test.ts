import test from "node:test";
import assert from "node:assert/strict";
import { ConsoleLine, controlCharacter } from "./consoleLine";
import { projectCommands, rememberCommand, suggestCommands, type ConsoleProject } from "./consoleCommands";

const EMPTY: ConsoleProject = { topLevel: [], npmScripts: [], isWindows: true };

test("Ctrl turns letters into control characters, and leaves other keys alone", () => {
  assert.equal(controlCharacter("c"), "\x03");
  assert.equal(controlCharacter("D"), "\x04");
  assert.equal(controlCharacter("["), "\x1b");
  assert.equal(controlCharacter("1"), "1");
});

test("the typed line follows letters and backspace, and starts again after Enter or Ctrl+C", () => {
  const line = new ConsoleLine();
  line.type("git x");
  line.type("\x7f");
  assert.equal(line.current, "git ");
  line.type("\r");
  assert.equal(line.current, "");
  line.type("a\x03");
  assert.equal(line.current, "");
  line.type("\x7f");
  assert.equal(line.current, "");
});

test("the typed line is unknown once the shell may have changed it", () => {
  for (const key of ["\t", "\x1b[A", "\x12"]) {
    const line = new ConsoleLine();
    line.type(`g${key}`);
    line.type("x\x7f");
    assert.equal(line.current, undefined);
    line.type("\r");
    assert.equal(line.current, "");
  }
});

test("commands fit the project and the system", () => {
  assert.deepEqual(projectCommands(EMPTY), []);
  const project = { ...EMPTY, topLevel: ["gradlew", "gradlew.bat"], openFile: "my app/main.py" };
  assert.deepEqual(projectCommands(project).slice(0, 2), ['python "my app/main.py"', ".\\gradlew build"]);
  assert.deepEqual(projectCommands({ ...project, isWindows: false }).slice(0, 2), ['python3 "my app/main.py"', "./gradlew build"]);
});

test("names from the project can't add commands of their own", () => {
  const project = {
    ...EMPTY,
    topLevel: ["package.json"],
    npmScripts: ["build:app", "x; rm -rf .", "a\nb", "--flag"],
    openFile: "$(evil).py",
  };
  assert.deepEqual(projectCommands(project), ["npm run build:app", "npm install"]);
});

test("suggestions carry on from what's typed, recent ones first and none twice", () => {
  const project = ["git status", "git push"];
  assert.deepEqual(suggestCommands("git p", ["git push", "git pull"], project, 6), ["git push", "git pull"]);
  assert.deepEqual(suggestCommands("git status", [], project, 6), []);
  assert.equal(suggestCommands("", [], project, 3).length, 3);
  assert.deepEqual(suggestCommands(undefined, ["git push"], project, 6), []);
});

test("recent commands are kept once, latest first, without any that would run by themselves", () => {
  assert.deepEqual(rememberCommand(["a", "b"], " b "), ["b", "a"]);
  assert.deepEqual(rememberCommand(["a"], "b\nc"), ["a"]);
  assert.deepEqual(rememberCommand(["a"], "b^C"), ["a"]);
  assert.deepEqual(rememberCommand(["a", "b"], "c", 2), ["c", "a"]);
});
