import test from "node:test";
import assert from "node:assert/strict";
import type { FileSymbol } from "./references";
import { scanSymbols } from "./scan";

/** "Kind name", with members as "Kind Container.name". */
function flat(symbols: readonly FileSymbol[], container = ""): string[] {
  return symbols.flatMap((s) => [`${s.kind} ${container}${s.name}`, ...flat(s.children ?? [], `${container}${s.name}.`)]);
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
  assert.deepEqual(flat(scanSymbols(source, "c")), [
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
  assert.deepEqual(flat(scanSymbols(source, "c")), [
    "Struct point", "Field point.x", "Field point.y", "Field point.next", "Field point.draw", "Field point.raw", "Field point.f",
    "Variable origin",
    "Struct Flags", "Field Flags.bits", "Struct FlagsPtr",
    "Struct node", "Field node.v", "Struct Node",
    "Enum Color", "EnumMember Color.RED", "EnumMember Color.GREEN", "EnumMember Color.BLUE",
    "EnumMember ANON", "Type size", "Type compare", "Function make", "Variable start",
  ]);
});

test('C: declarations inside extern "C" are top-level', () => {
  assert.deepEqual(flat(scanSymbols('extern "C" { int f(void); int g; }\nint h;', "c")), ["Function f", "Variable g", "Variable h"]);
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
  assert.deepEqual(flat(scanSymbols(source, "java")), [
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
  assert.deepEqual(flat(scanSymbols("} int x; struct s { int y;", "c")), ["Variable x", "Struct s", "Field s.y"]);
});
