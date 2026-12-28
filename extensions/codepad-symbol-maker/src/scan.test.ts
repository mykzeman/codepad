import test from "node:test";
import assert from "node:assert/strict";
import type { FileSymbol } from "./references";
import { scanSymbols, type ScannableLanguage } from "./scan";

/** "Kind name", with members as "Kind Container.name". */
function flat(symbols: readonly FileSymbol[], container = ""): string[] {
  return symbols.flatMap((s) => [`${s.kind} ${container}${s.name}`, ...flat(s.children ?? [], `${container}${s.name}.`)]);
}

/** Also checks that every symbol is on the line it says. */
function scan(source: string, language: ScannableLanguage): FileSymbol[] {
  const lines = source.split("\n");
  const check = (symbols: readonly FileSymbol[]): void => {
    for (const { name, line, children = [] } of symbols) {
      assert.ok(line !== undefined && lines[line]?.includes(name), `${name} isn't on line ${line}: ${lines[line ?? 0]}`);
      check(children);
    }
  };
  const symbols = scanSymbols(source, language);
  check(symbols);
  return symbols;
}

test("C: functions, prototypes, variables and macros, but no locals or parameters", () => {
  const source = `
#ifndef APP_H
#define APP_H
#include "app.h"
#define LIMIT 10
#define MAX(a, b) \\
  ((a) > (b) ? (a) : (b))
/* int commented; */
extern int total, *cursor, table[LIMIT];
static const char *names[] = { "a;b", "}" }, sep = ';';
int add(int a, int b);
static inline char *join(const char *a) { int local = 1; if (a) { local++; } return 0; }
int (*handler)(int) = 0;
EXPORT(add);
int main(void) { return 0; }
#endif`;
  assert.deepEqual(flat(scan(source, "c")), [
    "Macro LIMIT", "Macro MAX",
    "Variable total", "Variable cursor", "Variable table", "Variable names", "Variable sep",
    "Function add", "Function join", "Variable handler", "Function main",
  ]);
});

test("C: structs, unions, enums and typedefs", () => {
  const source = `
struct point { int x, y; struct point *next; void (*draw)(void); union { int raw; float f; }; } origin;
struct later;
typedef struct { unsigned bits : 3; } Flags, *FlagsPtr;
typedef struct node { int v; } Node;
typedef enum { RED = 1, GREEN = (1 << 2), BLUE } Color;
enum { ANON };
typedef unsigned long size;
typedef int (*compare)(const void *, const void *);
struct point *make(void) { struct point p = { 1, 2 }; return 0; }
struct point start = { 1, 2 };`;
  assert.deepEqual(flat(scan(source, "c")), [
    "Struct point", "Field point.x", "Field point.y", "Field point.next", "Field point.draw", "Field point.raw", "Field point.f",
    "Variable origin",
    "Struct Flags", "Field Flags.bits", "Struct FlagsPtr",
    "Struct node", "Field node.v", "Struct Node",
    "Enum Color", "EnumMember Color.RED", "EnumMember Color.GREEN", "EnumMember Color.BLUE",
    "EnumMember ANON", "Type size", "Type compare", "Function make", "Variable start",
  ]);
});

test('C: declarations inside extern "C" are top-level', () => {
  assert.deepEqual(flat(scan('extern "C" { int f(void); int g; }\nint h;', "c")), ["Function f", "Variable g", "Variable h"]);
});

test("Java: types, members and nested types, but no locals or parameters", () => {
  const source = `
package a.b;
import java.util.*;
@SuppressWarnings({"unchecked", "x"})
public final class Shop<T extends Comparable<T>> extends Base implements A, B {
  private final Map<String, List<Integer>> stock = new HashMap<String, List<Integer>>(), spare;
  @Deprecated int[] a = {1, 2}, b;
  Runnable job = () -> { int hidden = 1; };
  static { int hidden = 2; }
  public Shop(int size) { this.size = size; }
  @Override public <R> List<R> find(Map<String, R> by) throws Exception { for (int i = 0; i < 3; i++) {} return null; }
  abstract void stop();
  interface Listener { void changed(String text); default int level() { return 1; } }
  String text = """
    class Fake { }
    """;
}
enum Size { @Deprecated SMALL(1) { int f() { return 1; } }, LARGE(2); private final int cm; Size(int cm) { this.cm = cm; } }
record Point(int x, int y) { Point { } double length() { return 0; } }
@interface Marker { int value() default 5; }`;
  assert.deepEqual(flat(scan(source, "java")), [
    "Class Shop", "Field Shop.stock", "Field Shop.spare", "Field Shop.a", "Field Shop.b", "Field Shop.job",
    "Constructor Shop.Shop", "Method Shop.find", "Method Shop.stop",
    "Interface Shop.Listener", "Method Shop.Listener.changed", "Method Shop.Listener.level", "Field Shop.text",
    "Enum Size", "EnumMember Size.SMALL", "EnumMember Size.LARGE", "Field Size.cm", "Constructor Size.Size",
    "Class Point", "Method Point.length",
    "Interface Marker", "Method Marker.value",
  ]);
});

test("unfinished code doesn't hang or throw", () => {
  const source = "class A { int x; enum E { P, Q; void f( { ";
  for (let i = 0; i <= source.length; i++) {
    scanSymbols(source.slice(0, i), "java");
    scanSymbols(source.slice(0, i), "c");
  }
  assert.deepEqual(flat(scan("} int x; struct s { int y;", "c")), ["Variable x", "Struct s", "Field s.y"]);
});

test("C++: namespaces, classes, templates and members defined outside their class", () => {
  const source = `
#pragma once
#define SPEED 5
using namespace std;
using Id = unsigned int;
namespace game::core {
class Later;
enum class State : uint8_t { Idle, Run = 2 };
template <typename T, class U = std::vector<int>>
class Pool final : public Base<T>, private Other {
public:
  Pool() : size(0), items{1, 2} { int hidden = 1; }
  explicit Pool(int n);
  virtual ~Pool() = default;
  [[nodiscard]] bool empty() const noexcept { return true; }
  virtual void tick(float dt) = 0;
  bool operator==(const Pool& o) const { return true; }
  Pool& operator=(const Pool&) = delete;
  friend void swap(Pool& a, Pool& b);
protected:
  std::map<std::string, std::vector<int>> items, spare;
  std::function<void(int)> callback;
  int size{0}, limit = 3;
  static constexpr const char* text = R"(class Fake { })";
};
}
int core::Pool::count = 0;
void Hero::jump(int height) { int hidden; }
Hero::Hero(int hp) : Base(hp), hp_{hp} { }
Hero::~Hero() { }
std::unique_ptr<Hero> makeHero() { return {}; }
auto twice = [](int a) { return a * 2; };`;
  assert.deepEqual(flat(scan(source, "cpp")), [
    "Macro SPEED", "Type Id",
    "Enum State", "EnumMember State.Idle", "EnumMember State.Run",
    "Class Pool", "Constructor Pool.Pool", "Constructor Pool.Pool", "Constructor Pool.Pool",
    "Method Pool.empty", "Method Pool.tick", "Field Pool.items", "Field Pool.spare", "Field Pool.callback",
    "Field Pool.size", "Field Pool.limit", "Field Pool.text",
    "Variable count", "Method jump", "Constructor Hero", "Constructor Hero", "Function makeHero", "Variable twice",
  ]);
});

test("C++: Unreal's macros don't hide what they decorate", () => {
  const source = `
UENUM(BlueprintType)
enum class EMood : uint8 { Calm UMETA(DisplayName = "Calm"), Angry };
UCLASS(Blueprintable)
class MYGAME_API AHero : public ACharacter {
  GENERATED_BODY()
public:
  AHero();
  UPROPERTY(EditAnywhere, Category = "Stats")
  float Health = 100.f;
  UFUNCTION(BlueprintCallable)
  void Heal(float Amount);
};`;
  assert.deepEqual(flat(scan(source, "cpp")), [
    "Enum EMood", "EnumMember EMood.Calm", "EnumMember EMood.Angry",
    "Class AHero", "Constructor AHero.AHero", "Field AHero.Health", "Method AHero.Heal",
  ]);
});

test("C++: Unreal's delegates are types, whatever comes before their name", () => {
  const source = `
DECLARE_LOG_CATEGORY_EXTERN(LogGame, Log, All);
DECLARE_DELEGATE(FOnDone);
DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FOnHit, float, Damage);
DECLARE_DELEGATE_RetVal_OneParam(TMap<FName, int32>, FGetScores, int32);
UCLASS()
class AHero : public AActor {
  GENERATED_BODY()
public:
  DECLARE_EVENT(AHero, FJumped);
  UPROPERTY(BlueprintAssignable)
  FOnHit OnHit;
  UPROPERTY()
  TObjectPtr<UStaticMeshComponent> Mesh;
};`;
  assert.deepEqual(flat(scan(source, "cpp")), [
    "Type FOnDone", "Type FOnHit", "Type FGetScores",
    "Class AHero", "Type AHero.FJumped", "Field AHero.OnHit", "Field AHero.Mesh",
  ]);
});

test("C#: types, members, properties and events, but no locals or parameters", () => {
  const source = `
#define DEBUG_MODE
using System;
using static System.Math;
#region Don't trip on this
[assembly: Foo("x")]
namespace Game.Units {
  public delegate void Hit(int amount);
  [RequireComponent(typeof(Rigidbody))]
  public partial class Hero<T> : MonoBehaviour, IUnit where T : class, new() {
    [Header("Stats")] [SerializeField] private int health = 5, armor;
    private readonly Dictionary<string, List<int>> bag = new Dictionary<string, List<int>>();
    private (int x, int y) cell;
    public static event Action<int> OnHit;
    public int Health { get; private set; } = 100;
    public bool IsDead => health <= 0;
    public string Path => @"C:\";
    public string Raw => """ class Fake { } """;
    public int this[int i] { get { return i; } }
    public Hero(int h) : base(h) { int hidden = 1; }
    private void Update() { if (health > 0) { Run(); } }
    public TItem Find<TItem>(string id) where TItem : class { return null; }
    public (int, int) Split(int n) => (n, n);
    IEnumerator Wait() { yield return null; }
    protected abstract void Die();
    public static Hero<T> operator +(Hero<T> a, Hero<T> b) { return a; }
    private enum Mode { [Obsolete] Idle, Run = 1 << 2 }
    private struct Slot { public int Count; }
  }
  public interface IUnit { void Tick(float dt); int Level { get; } }
  public record Point(int X, int Y);
  public readonly record struct Size(int W) { public int Area() => W; }
}`;
  assert.deepEqual(flat(scan(source, "csharp")), [
    "Delegate Hit",
    "Class Hero", "Field Hero.health", "Field Hero.armor", "Field Hero.bag", "Field Hero.cell", "Event Hero.OnHit",
    "Property Hero.Health", "Property Hero.IsDead", "Property Hero.Path", "Property Hero.Raw",
    "Constructor Hero.Hero", "Method Hero.Update", "Method Hero.Find", "Method Hero.Split", "Method Hero.Wait", "Method Hero.Die",
    "Enum Hero.Mode", "EnumMember Hero.Mode.Idle", "EnumMember Hero.Mode.Run", "Struct Hero.Slot", "Field Hero.Slot.Count",
    "Interface IUnit", "Method IUnit.Tick", "Property IUnit.Level",
    "Class Point", "Struct Size", "Method Size.Area",
  ]);
});

test("C#: file-scoped namespaces and top-level statements", () => {
  const source = `
using System;
namespace Game;
var player = new Player { Name = "A" };
Console.WriteLine("Hello");
if (player != null) { Run(); }
class Player { public string Name; }`;
  assert.deepEqual(flat(scan(source, "csharp")), ["Class Player", "Field Player.Name"]);
});

test("GDScript: declarations and inner classes, but nothing in function bodies", () => {
  const source = `
@tool
class_name Hero extends CharacterBody2D
# var commented = 1
signal died(reason: String)
enum State { IDLE, RUN = 2, }
enum {
	LEFT,
	RIGHT,
}
const SPEED := 300.0
@export var health: int = 10
@export_range(0, 10, 0.1) var power = 1
@onready var sprite: Sprite2D = $Sprite2D
var score: int:
	set(value):
		var hidden = value
		score = value
var items = {
	"a": func(x): return x,
}
static func make(
	a: int,
	b := "func fake():",
) -> Hero:
	var hidden = 1
	return null
class Slot extends RefCounted:
	var count = 0

	func _init(c):
		count = c
	class Inner:
		var deep
	func clear() -> void:
		pass
func _ready() -> void:
	var hidden = """
func fake():
"""`;
  assert.deepEqual(flat(scan(source, "gdscript")), [
    "Class Hero", "Signal died", "Enum State", "EnumMember State.IDLE", "EnumMember State.RUN",
    "EnumMember LEFT", "EnumMember RIGHT", "Constant SPEED", "Variable health", "Variable power", "Variable sprite",
    "Variable score", "Variable items", "Function make",
    "Class Slot", "Variable Slot.count", "Constructor Slot._init", "Class Slot.Inner", "Variable Slot.Inner.deep", "Function Slot.clear",
    "Function _ready",
  ]);
});

test("Lua: functions, variables and table members, but nothing inside functions or blocks", () => {
  const source = `
--[[ local commented = 1 ]]
local Player = { speed = 1, go = function() local hidden = 1 end }
Player.__index = Player
local a <const>, b = 1, [[ local fake = 1 ]]
score = 0
function Player.new(x) local self = setmetatable({}, Player) hidden = 2 return self end
function Player:jump(height)
  if height > 1 then for i = 1, 2 do hidden = i end elseif height == 0 then hidden = 3 else hidden = 4 end
  repeat hidden = 5 until true
  while true do break end
end
for i = 1, 3 do hidden = i end
if score == 0 then hidden = 1 end
local function helper() end
function love.update(dt) end
print("x")
score = 5`;
  assert.deepEqual(flat(scan(source, "lua")), [
    "Variable Player", "Field Player.__index", "Method Player.new", "Method Player.jump",
    "Variable a", "Variable b", "Variable score", "Function helper", "Table love", "Method love.update",
  ]);
});

test("Lua: Luau types and if expressions", () => {
  const source = `
export type Point = { x: number }
local size: number, name: string? = if big then 2 else 1, "n"
local after = 1`;
  assert.deepEqual(flat(scan(source, "lua")), ["Type Point", "Variable size", "Variable name", "Variable after"]);
});

test("Python: classes, functions, module variables and fields set on self, but no locals", () => {
  const source = `#!/usr/bin/env python3
"""def fake(): pass"""
import os
from enum import Enum
MAX_SPEED = 10
name, (skipped) = "a", 1
first, second = 1, 2
count: int = 0
later: str
count += 1
name.upper = 1
items = {
    "a": 1,
}
type Pair = tuple[int, int]
@decorator(x=1)
async def load(
    path,  # fake = 1
    mode="r",
) -> str:
    hidden = 1
    self.hidden = 2
class State(Enum):
    IDLE = 1
    RUN = "run"
class Hero(Base, metaclass=Meta):
    """hidden = 1"""
    lives: int = 3
    def __init__(self, x):
        self.x = x
        self.y: float = 0
        self.a, self.b = 1, 2
        if self.x == 1:
            self.x = 2
        local = self.x
    @property
    def health(self): return 1
    @health.setter
    def health(self, value):
        self.items[0] = value
    class Inner:
        deep = 1
    def jump(self):
        def nested(): pass
if first: second = 1
else: first = 2
try:
    hidden = 1
finally: pass
if __name__ == "__main__":
    hidden = 1`;
  assert.deepEqual(flat(scan(source, "python")), [
    "Constant MAX_SPEED", "Variable first", "Variable second", "Variable count", "Variable later", "Variable items", "Type Pair",
    "Function load", "Enum State", "EnumMember State.IDLE", "EnumMember State.RUN",
    "Class Hero", "Field Hero.lives", "Constructor Hero.__init__", "Field Hero.x", "Field Hero.y", "Field Hero.a", "Field Hero.b",
    "Method Hero.health", "Class Hero.Inner", "Field Hero.Inner.deep", "Method Hero.jump",
  ]);
});

test("unfinished code doesn't hang or throw in any language", () => {
  const source = "namespace N { template <class T> class A : B<int> { public: [X] int x{1}; enum E { P, Q }; void f<T>( { local a = [[ function x.y( @export var z = \"\"\"";
  for (const language of ["c", "cpp", "csharp", "java", "gdscript", "lua", "python"] as const) {
    for (let i = 0; i <= source.length; i++) {
      scanSymbols(source.slice(0, i), language);
      scanSymbols(source.slice(i), language);
    }
  }
});

test("lines are counted through comments, long strings and continued lines", () => {
  const line = (source: string, language: ScannableLanguage, name: string) =>
    scan(source, language).flatMap((s) => [s, ...(s.children ?? [])]).find((s) => s.name === name)?.line;

  const c = "/* one\ntwo */\n#define BIG(a) \\\n  (a)\n#define NEXT 1 /* a\nb */\r\nint used(void) { return after(); }\nint after(void);";
  assert.deepEqual(["BIG", "NEXT", "used", "after"].map((name) => line(c, "c", name)), [2, 4, 6, 7]);
  assert.equal(line('var a = @"x\ny";\nclass Hero {\n  int hp;\n}', "csharp", "hp"), 3);
  assert.equal(line("--[[ a\nb ]]\nlocal s = [[\nx\n]]\nfunction run() end", "lua", "run"), 5);
  assert.equal(line('var s = """\nx\n"""\nvar t = 1 + \\\n  2\nenum Kind {\n  A,\n  B,\n}\nfunc run():\n  pass', "gdscript", "B"), 7);
  assert.equal(line('"""a\nb"""\nx = [\n  1,\n]\ndef run():\n  pass', "python", "run"), 5);
});
