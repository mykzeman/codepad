import type * as ast from "./ast";
import { calledName } from "./binder";
import type { FileModel } from "./fileModel";
import { symbolsAt } from "./navigation";
import { type KotlinSymbol, type ParameterInfo } from "./symbols";
import type { Type, Types } from "./types";

export interface Hover {
  readonly start: number;
  readonly end: number;
  /** The declaration of what's there, as Kotlin code. */
  readonly code: string;
  /** What the declaration is of, whose comment documentationOf() can read. */
  readonly symbol: KotlinSymbol;
}

export function hoverAt(model: FileModel, offset: number): Hover | undefined {
  const use = model.useAt(offset);
  const declared = model.declarationAt(offset);
  if (use && !declared && !model.resolve(use).isCertain) {
    return undefined; // Better nothing than something else of that name.
  }
  const [symbol] = symbolsAt(model, offset);
  if (!symbol) {
    return undefined;
  }
  const { start, end } = declared ? { start: symbol.nameStart, end: symbol.nameEnd } : use!;
  const type = declared || use?.role !== "value" ? undefined : model.typeAtUse(use);
  return { start, end, symbol, code: signatureOf(symbol, model, type) };
}

/** `fun <T> List<T>.first(): T`, without its body. */
export function signatureOf(symbol: KotlinSymbol, model: FileModel, typeHere?: Type): string {
  const { types } = model;
  const { name, kind, parent } = symbol;
  const modifiers = symbol.modifiers.filter((m) => SHOWN_MODIFIERS.has(m)).map((m) => `${m} `).join("");
  const typeParameters = symbol.typeParameters.length > 0 ? `<${symbol.typeParameters.map((p) => p.name + (p.bound ? ` : ${types.show(types.declared(p.bound, symbol)) ?? "?"}` : "")).join(", ")}>` : "";
  const owner = symbol.receiverType ? types.show(types.declared(symbol.receiverType, symbol)) : kind === "function" || kind === "property" || kind === "enumEntry" ? parent?.name : undefined;
  const path = owner ? `${owner}.${name}` : name;
  switch (kind) {
    case "function":
      return `${modifiers}fun ${typeParameters && `${typeParameters} `}${path}${parameterList(symbol)}${returnOf(symbol, model)}`;
    case "variable":
    case "property":
    case "parameter": {
      const type = types.show(typeHere ?? model.typeOfSymbol(symbol));
      const keyword = kind === "parameter" ? "" : symbol.isMutable ? "var " : "val ";
      return `${modifiers}${keyword}${path}${type ? `: ${type}` : (symbol.detail ?? "")}`;
    }
    case "enumEntry":
      return `enum entry ${path}`;
    case "typeParameter":
      return `type parameter ${name}${symbol.supertypes.length > 0 ? ` : ${types.show(types.declared(symbol.supertypes[0], symbol)) ?? "?"}` : ""}`;
    case "typealias":
      return `typealias ${name}${typeParameters} = ${types.show(types.declared(symbol.supertypes[0], symbol)) ?? "?"}`;
    default: {
      const keyword = kind === "enum" ? "enum class" : kind;
      const supertypes = symbol.supertypes.map((s) => types.show(types.declared(s, symbol))).filter((s) => s && !s.startsWith("Enum<"));
      const parameters = symbol.parameters?.length ? parameterList(symbol) : "";
      return `${modifiers}${keyword} ${name}${typeParameters}${parameters}${supertypes.length > 0 ? ` : ${supertypes.join(", ")}` : ""}`;
    }
  }
}

const SHOWN_MODIFIERS = new Set(["private", "protected", "internal", "abstract", "open", "sealed", "data", "annotation", "value", "inner", "companion", "suspend", "infix", "operator", "const", "lateinit"]);

function returnOf(symbol: KotlinSymbol, model: FileModel): string {
  const type = model.types.show(model.typeOfSymbol(symbol));
  return type && type !== "Unit" ? `: ${type}` : "";
}

const parameterText = ({ name, detail, isOptional, isVararg }: ParameterInfo) => `${isVararg ? "vararg " : ""}${name}${detail ?? ""}${isOptional ? " = ..." : ""}`;
const parameterList = ({ parameters = [] }: KotlinSymbol) => `(${parameters.map(parameterText).join(", ")})`;

/** The comment before a declaration, as Markdown, given the text of the file it's in. */
export function documentationOf(source: string, { start, kind }: KotlinSymbol): string | undefined {
  const before = kind === "parameter" || kind === "variable" ? "" : source.slice(0, start).trimEnd();
  const open = before.endsWith("*/") ? before.lastIndexOf("/**") : -1;
  if (open === -1 || before.indexOf("*/", open) !== before.length - 2) {
    return undefined;
  }
  const text = before
    .slice(open + 3, -2)
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/, "").trimEnd())
    .join("\n")
    .replace(/(?<!\])\[([\w.]+)\](?![[(])/g, "`$1`")
    .replace(/^\s*@(param|property|throws|exception)\s+(\S+)\s*/gm, (_, tag: string, name: string) => `\n- ${tag === "param" || tag === "property" ? "" : "throws "}\`${name}\`: `)
    .replace(/^\s*@return\s+/gm, "\n- returns ")
    .replace(/^\s*@(\w+)\s*/gm, "\n- $1: ");
  return text.trim() || undefined;
}

export interface CallHint {
  readonly label: string;
  /** Where each parameter is in the label. */
  readonly parameters: readonly (readonly [start: number, end: number])[];
  /** The one the cursor is at. */
  readonly parameter?: number;
  readonly symbol?: KotlinSymbol;
}

export interface CallHints {
  readonly hints: readonly CallHint[];
  /** The one that suits the arguments so far. */
  readonly active: number;
}

/** What to call the argument that's still to be typed. */
export const ARGUMENT_MARKER = "codepadArgument_";

/** `f(1, |)` has nothing to show where the cursor is, so this puts a name there. */
export function withArgument(source: string, offset: number): string {
  return /[(,=]\s*$/.test(source.slice(Math.max(0, offset - 200), offset)) ? source.slice(0, offset) + ARGUMENT_MARKER + source.slice(offset) : source;
}

/** Parameters for the call whose parentheses the cursor is in. The model is of a source from withArgument(). */
export function callHintsAt(model: FileModel, offset: number): CallHints | undefined {
  const call = model.calls.filter((c) => isInParentheses(c, model.source, offset)).at(-1);
  if (!call) {
    return undefined;
  }
  const argument = call.arguments.find((a) => offset <= a.end);
  const toHint = (name: string, texts: string[], rest: string, more: Partial<CallHint>): CallHint => {
    let at = name.length + 1;
    const parameters = texts.map((t): [number, number] => [at, (at += t.length + 2) - 2]);
    return { label: `${name}(${texts.join(", ")})${rest}`, parameters, ...more };
  };
  const signatures = model.signatures(call, argument);
  if (signatures.length === 0) {
    const type = model.valueType(call.callee);
    const show = (t: Type | undefined) => model.types.show(t) ?? "?";
    const name = calledName(call.callee)?.text ?? "";
    return type?.kind === "function" && name
      ? { active: 0, hints: [toHint(name, type.parameters.map(show), `: ${show(type.returns)}`, { parameter: argument ? call.arguments.indexOf(argument) : 0 })] }
      : undefined;
  }
  const hints = signatures.map(({ symbol, parameter }) =>
    toHint(symbol.name, (symbol.parameters ?? []).map(parameterText), symbol.kind === "function" ? returnOf(symbol, model) : "", { symbol, parameter }),
  );
  return { hints, active: Math.max(0, signatures.findIndex((s) => s.isFitting)) };
}

function isInParentheses(call: ast.CallExpression, source: string, offset: number): boolean {
  const open = (call.typeArguments.at(-1)?.end ?? call.callee.end) + /^[\s>]*/.exec(source.slice(call.typeArguments.at(-1)?.end ?? call.callee.end, call.end))![0].length;
  if (source[open] !== "(" || offset <= open || offset > call.end) {
    return false;
  }
  // A lambda has other things going on inside, and may come after the ")".
  if (call.arguments.some((a) => a.value.kind === "lambda" && a.value.start < offset && offset < a.value.end)) {
    return false;
  }
  const last = call.arguments.filter((a) => a.end <= offset).at(-1);
  return !/^\s*\)/.test(source.slice(last ? last.end : open + 1, offset));
}
