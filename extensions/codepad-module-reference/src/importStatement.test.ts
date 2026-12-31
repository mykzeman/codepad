import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildImportStatement, importInsertLine, parseImportPath, planImportInsertion } from "./importStatement";
import type { RuleSetImports } from "./ruleSetTypes";

const rulesDir = path.join(__dirname, "..", "..", "codepad-rules");

function loadImports(fileName: string): RuleSetImports {
  return JSON.parse(fs.readFileSync(path.join(rulesDir, fileName), "utf8")).imports;
}

test("buildImportStatement() renders each language's real syntax", () => {
  assert.equal(buildImportStatement(loadImports("c.json"), "stdio.h"), "#include <stdio.h>");
  assert.equal(buildImportStatement(loadImports("java.json"), "java.util.List"), "import java.util.List;");
  assert.equal(buildImportStatement(loadImports("kotlin.json"), "kotlin.collections.List"), "import kotlin.collections.List");
});

test("parseImportPath() round-trips with buildImportStatement() for every language", () => {
  for (const [fileName, samplePath] of [
    ["c.json", "stdio.h"],
    ["java.json", "java.util.List"],
    ["kotlin.json", "kotlin.collections.List"],
    ["cpp.json", "SDL3/SDL.h"],
    ["csharp.json", "System.Collections.Generic"],
    ["lua.json", "socket.http"],
    ["python.json", "urllib.request"],
    ["python.json", "Path"],
    ["python.json", "numpy as np"],
  ] as const) {
    const rules = loadImports(fileName);
    const statement = buildImportStatement(rules, samplePath);
    assert.equal(parseImportPath(rules, statement), samplePath, `round-trip failed for ${fileName}`);
  }
});

test("parseImportPath() returns undefined for a line that doesn't match the template", () => {
  const rules = loadImports("java.json");
  assert.equal(parseImportPath(rules, "package com.example;"), undefined);
});

test("parseImportPath() tolerates surrounding whitespace", () => {
  const rules = loadImports("c.json");
  assert.equal(parseImportPath(rules, "   #include <stdio.h>  "), "stdio.h");
});

test("planImportInsertion() reports alreadyPresent when the path is already imported", () => {
  const rules = loadImports("java.json");
  const existing = ["import java.util.List;", "import java.util.Map;"];

  const plan = planImportInsertion(rules, existing, "java.util.List");
  assert.deepEqual(plan, { alreadyPresent: true });
});

test("planImportInsertion() plans an append when the path isn't imported yet", () => {
  const rules = loadImports("java.json");
  const existing = ["import java.util.List;", "import java.util.Map;"];

  const plan = planImportInsertion(rules, existing, "java.util.Scanner");
  assert.deepEqual(plan, {
    alreadyPresent: false,
    statement: "import java.util.Scanner;",
    insertIndex: 2,
  });
});

test("planImportInsertion() plans insertIndex 0 for a file with no existing imports", () => {
  const rules = loadImports("c.json");
  const plan = planImportInsertion(rules, [], "stdio.h");
  assert.deepEqual(plan, {
    alreadyPresent: false,
    statement: "#include <stdio.h>",
    insertIndex: 0,
  });
});

test("Lua modules are assigned to a variable named after them", () => {
  const rules = loadImports("lua.json");
  assert.equal(buildImportStatement(rules, "socket.http"), 'local http = require("socket.http")');
  assert.equal(parseImportPath(rules, 'local web = require("socket.http")'), "socket.http");
});

test("parseImportPath() doesn't take C#'s using statements for imports", () => {
  const rules = loadImports("csharp.json");
  assert.equal(parseImportPath(rules, "using var file = File.OpenRead(path);"), undefined);
  assert.equal(parseImportPath(rules, "using (reader);"), undefined);
});

test("importInsertLine() goes after the existing imports, but not inside a conditional block", () => {
  const rules = loadImports("csharp.json");
  assert.equal(importInsertLine(rules, ["using System;", "using UnityEngine;", "#if UNITY_EDITOR", "using UnityEditor;", "#endif", "class A {}"]), 2);
  const c = loadImports("c.json");
  assert.equal(importInsertLine(c, ["#ifndef A_H", "#define A_H", "#include <stdio.h>", "#ifdef X", "#include <math.h>", "#endif", "#endif"]), 3);
});

test("importInsertLine() keeps what must come first above a file's first import", () => {
  assert.equal(importInsertLine(loadImports("c.json"), ["int x;"]), 0);
  assert.equal(importInsertLine(loadImports("cpp.json"), ["// Hero", "#pragma once", "class A;"]), 2);
  assert.equal(importInsertLine(loadImports("java.json"), ["// Hero", "package a.b;", "class A {}"]), 2);
  assert.equal(importInsertLine(loadImports("csharp.json"), ["#define DEMO", "global using System;", "class A {}"]), 2);
  assert.equal(importInsertLine(loadImports("csharp.json"), ["class A {}"]), 0);
});

test("Unreal's headers are included with quotes, and other C++ headers without", () => {
  const cpp = loadImports("cpp.json");
  const unreal = JSON.parse(fs.readFileSync(path.join(rulesDir, "..", "codepad-unreal", "unreal.json"), "utf8")).imports;
  const rules = { ...cpp, stdlib: [...cpp.stdlib, ...unreal] };
  assert.equal(buildImportStatement(rules, "GameFramework/Actor.h"), '#include "GameFramework/Actor.h"');
  assert.equal(buildImportStatement(rules, "vector"), "#include <vector>");
  assert.deepEqual(planImportInsertion(rules, ['#include "Engine/World.h"'], "Engine/World.h"), { alreadyPresent: true });
  assert.equal(importInsertLine(rules, ['#include "Hero.h"', "", "int x;"]), 1);
});

test("Python names are imported from their module", () => {
  const rules = loadImports("python.json");
  assert.equal(buildImportStatement(rules, "math"), "import math");
  assert.equal(buildImportStatement(rules, "Path"), "from pathlib import Path");
  assert.equal(new Set(rules.stdlib.map((entry) => entry.path)).size, rules.stdlib.length, "paths tell entries apart");
});

test("importInsertLine() goes after Python's imports, but not inside a function, condition, string or brackets", () => {
  const line = (source: string) => importInsertLine(loadImports("python.json"), source.split("\n"));
  assert.equal(line("import os\nfrom math import pi\n\nx = 1"), 2);
  assert.equal(line("from __future__ import annotations\n\ndef f():\n    import os"), 1);
  assert.equal(line("from math import (  # both :(\n    pi,\n    sqrt,\n)\nx = 1"), 4);
  assert.equal(line("from math import pi, \\\n    sqrt\nx = 1"), 2);
  assert.equal(line("import os\ntry:\n    import numpy\nexcept ImportError:\n    pass"), 1);
  assert.equal(line('import os\ntext = """\nimport fake\n"""'), 1);
});

test("importInsertLine() keeps a Python file's docstring and special comments above its first import", () => {
  const line = (source: string) => importInsertLine(loadImports("python.json"), source.split("\n"));
  assert.equal(line(""), 0);
  assert.equal(line("x = 1"), 0);
  assert.equal(line("# Adds numbers.\ndef add(): pass"), 0);
  assert.equal(line("#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nx = 1"), 2);
  assert.equal(line('"""A game."""\nx = 1'), 1);
  assert.equal(line("'''A game.'''\nx = 1"), 1);
  assert.equal(line('#!/usr/bin/env python3\n\n"""A game.\n\nMore.\n"""  # done\nx = 1'), 6);
  assert.equal(line('"a".upper()\nx = 1'), 0);
});

test("importInsertLine() keeps Unreal's generated include last", () => {
  const rules = loadImports("cpp.json");
  assert.equal(importInsertLine(rules, ["#pragma once", '#include "CoreMinimal.h"', '#include "Hero.generated.h"', "UCLASS()"]), 2);
  assert.equal(importInsertLine(rules, ["#pragma once", '#include "Hero.generated.h" // last']), 1);
});
