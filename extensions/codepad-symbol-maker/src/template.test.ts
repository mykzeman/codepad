import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { renderDeclaration } from "./template";
import type { RuleSetSymbolKind } from "./ruleSetTypes";

const rulesDir = path.join(__dirname, "..", "..", "codepad-rules");

function loadSymbolKind(fileName: string, kindId: string): RuleSetSymbolKind {
  const ruleSet = JSON.parse(fs.readFileSync(path.join(rulesDir, fileName), "utf8"));
  const kind = ruleSet.symbolKinds.find((k: RuleSetSymbolKind) => k.id === kindId);
  assert.ok(kind, `expected ${fileName} to define a "${kindId}" symbol kind`);
  return kind;
}

test("renders a C variable with multiple storage qualifiers", () => {
  const cVariable = loadSymbolKind("c.json", "variable");
  const result = renderDeclaration(cVariable, {
    modifiers: { storage: ["static", "const"] },
    type: "int",
    name: "count",
  });
  assert.equal(result, "static const int count;");
});

test("renders a C function with the (none) storage option as empty text", () => {
  const cFunction = loadSymbolKind("c.json", "function");
  const result = renderDeclaration(cFunction, {
    modifiers: { storage: ["none"] },
    type: "void",
    name: "doThing",
  });
  assert.equal(result, "void doThing(void) {\n    $0\n}");
});

test("renders a C struct with no modifiers or type", () => {
  const cStruct = loadSymbolKind("c.json", "struct");
  const result = renderDeclaration(cStruct, { name: "Point" });
  assert.equal(result, "struct Point {\n    $0\n};");
});

test("renders a Java field with two modifier groups", () => {
  const javaField = loadSymbolKind("java.json", "field");
  const result = renderDeclaration(javaField, {
    modifiers: { visibility: ["private"], qualifiers: ["static", "final"] },
    type: "int",
    name: "counter",
  });
  assert.equal(result, "private static final int counter;");
});

test("renders a Kotlin variable using its declaration (val/var) modifier", () => {
  const kotlinVariable = loadSymbolKind("kotlin.json", "variable");
  const result = renderDeclaration(kotlinVariable, {
    modifiers: { declaration: ["val"] },
    type: "Int",
    name: "total",
  });
  assert.equal(result, "val total: Int");
});

test("renders a Kotlin property with the default (empty-text) visibility option", () => {
  const kotlinProperty = loadSymbolKind("kotlin.json", "property");
  const result = renderDeclaration(kotlinProperty, {
    modifiers: { visibility: ["public"], declaration: ["var"] },
    type: "Int",
    name: "score",
  });
  assert.equal(result, "var score: Int");
});

test("renders a Kotlin class with visibility and a qualifier", () => {
  const kotlinClass = loadSymbolKind("kotlin.json", "class");
  const result = renderDeclaration(kotlinClass, {
    modifiers: { visibility: ["internal"], qualifiers: ["open"] },
    name: "Point",
  });
  assert.equal(result, "internal open class Point {\n    $0\n}");
});

test("throws with validation errors when selections are incomplete", () => {
  const javaField = loadSymbolKind("java.json", "field");
  assert.throws(
    () => renderDeclaration(javaField, { type: "int", name: "counter" }),
    /Cannot render declaration/,
  );
});

test("throws if a template references a placeholder no group/type/name covers", () => {
  const brokenKind: RuleSetSymbolKind = {
    id: "broken",
    label: "Broken",
    template: "{bogus} {name}",
  };
  assert.throws(() => renderDeclaration(brokenKind, { name: "x" }), /unresolved placeholder/);
});

const packs = ["codepad-unreal/unreal.json", "codepad-unity/unity.json", "codepad-godot/gdscript.json", "codepad-godot/csharp.json"];

test("every symbol kind in every rule set and engine renders with its first choices", () => {
  for (const fileName of [...fs.readdirSync(rulesDir).filter((f) => f.endsWith(".json")), ...packs.map((pack) => `../${pack}`)]) {
    const { symbolKinds } = JSON.parse(fs.readFileSync(path.join(rulesDir, fileName), "utf8")) as { symbolKinds: RuleSetSymbolKind[] };
    for (const kind of symbolKinds) {
      const modifiers = Object.fromEntries((kind.modifiers ?? []).map((group) => [group.id, [group.options[0].id]]));
      const result = renderDeclaration(kind, { modifiers, type: kind.types?.[0], name: "sample" });
      assert.ok(result.includes("sample"), `${fileName}: ${kind.id}`);
    }
  }
});

test("renders a Unity field, a C# read-only property and a Godot export", () => {
  assert.equal(
    renderDeclaration(loadSymbolKind("../codepad-unity/unity.json", "unity-field"), {
      modifiers: { access: ["inspector"] },
      type: "float",
      name: "speed",
    }),
    "[SerializeField] private float speed;",
  );
  assert.equal(
    renderDeclaration(loadSymbolKind("csharp.json", "property"), {
      modifiers: { visibility: ["public"], setter: ["none"] },
      type: "int",
      name: "Score",
    }),
    "public int Score { get; }",
  );
  assert.equal(
    renderDeclaration(loadSymbolKind("gdscript.json", "variable"), { modifiers: { annotation: ["export"] }, type: "int", name: "health" }),
    "@export var health: int",
  );
  assert.equal(
    renderDeclaration(loadSymbolKind("../codepad-godot/gdscript.json", "godot-node"), { type: "Sprite2D", name: "body" }),
    '@onready var body: Sprite2D = get_node("${1:Sprite2D}")$0',
  );
});

test("renders an Unreal actor, property and function", () => {
  assert.equal(
    renderDeclaration(loadSymbolKind("../codepad-unreal/unreal.json", "unreal-class"), { modifiers: { specifiers: ["none"] }, type: "AActor", name: "ADoor" }),
    "UCLASS()\nclass ADoor : public AActor {\n    GENERATED_BODY()\n\npublic:\n    $0\n};",
  );
  assert.equal(
    renderDeclaration(loadSymbolKind("../codepad-unreal/unreal.json", "unreal-property"), { modifiers: { access: ["edit"] }, type: "float", name: "Health" }),
    "UPROPERTY(EditAnywhere, BlueprintReadWrite)\nfloat Health = {};",
  );
  assert.equal(
    renderDeclaration(loadSymbolKind("../codepad-unreal/unreal.json", "unreal-function"), { modifiers: { access: ["callable"] }, type: "void", name: "Open" }),
    "UFUNCTION(BlueprintCallable)\nvoid Open() {\n    $0\n}",
  );
});
