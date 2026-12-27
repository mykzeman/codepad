import type { FileSymbol } from "./references";
import { joinedLines, LITERAL_OR_COMMENT } from "./scanGdscript";

const NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const DEFINITION = new RegExp(String.raw`^(?:async[ \t]+)?(class|def)[ \t]+(${NAME})(.*)`, "u");
const TYPE_ALIAS = new RegExp(String.raw`^type[ \t]+(${NAME})[ \t]*[=[]`, "u");
/** What's before the "=" of an assignment or the ":" of a type hint. */
const TARGETS = /^([^=()[\]:]+?)[ \t]*(?::[^=]*(?:=(?!=)|$)|=(?!=))/;
const TARGET = new RegExp(String.raw`^\*?(self\.)?(${NAME})$`, "u");
/** These come before a ":" without being names. */
const BLOCK_KEYWORDS: readonly string[] = ["else", "try", "finally", "lambda"];
const ENUM_BASE = /\b(?:Enum|IntEnum|StrEnum|Flag|IntFlag)\b/;

interface ClassScope {
  readonly indent: number;
  readonly isEnum: boolean;
  readonly children: FileSymbol[];
}

/**
 * Finds what a Python file declares. Locals are skipped, but what a method
 * assigns to self is listed with its class, as that's how Python declares fields.
 */
export function scanPython(text: string): FileSymbol[] {
  const symbols: FileSymbol[] = [];
  const classes: ClassScope[] = [];
  /** Lines deeper than this are the body of something that isn't a class. */
  let bodyOf = Infinity;
  /** The class whose method the current line is in. */
  let methodOf: ClassScope | undefined;

  for (const line of joinedLines(text.replace(LITERAL_OR_COMMENT, (match) => (match.startsWith("#") ? "" : "0")))) {
    const code = line.trim();
    const indent = line.length - line.trimStart().length;
    if (code === "") {
      continue;
    }
    if (indent > bodyOf) {
      if (methodOf) {
        addNew(methodOf.children, assignedNames(code, true), "Field");
      }
      continue;
    }
    while (classes.length > 0 && classes[classes.length - 1].indent >= indent) {
      classes.pop();
    }
    bodyOf = indent;
    methodOf = undefined;

    const owner = classes.at(-1);
    const scope = owner?.children ?? symbols;
    const [, keyword, name, rest] = DEFINITION.exec(code) ?? [];
    if (keyword === "class") {
      const isEnum = ENUM_BASE.test(/^[ \t]*(?:\[.*?\])?[ \t]*\((.*)\)/.exec(rest)?.[1] ?? "");
      const children: FileSymbol[] = [];
      scope.push({ name, kind: isEnum ? "Enum" : "Class", children });
      classes.push({ indent, isEnum, children });
      bodyOf = Infinity;
    } else if (keyword === "def") {
      // A property's setter has the same name as its getter.
      addNew(scope, [name], !owner ? "Function" : name === "__init__" ? "Constructor" : "Method");
      methodOf = owner;
    } else {
      const alias = TYPE_ALIAS.exec(code)?.[1];
      if (alias !== undefined) {
        addNew(scope, [alias], "Type");
      }
      for (const assigned of assignedNames(code, false)) {
        const isConstant = /^\p{Lu}[\p{Lu}\p{N}_]*$/u.test(assigned);
        addNew(scope, [assigned], owner?.isEnum ? "EnumMember" : isConstant ? "Constant" : owner ? "Field" : "Variable");
      }
    }
  }
  return symbols;
}

/** The names in "a, b = 1, 2" or "a: int = 1"; with `ofSelf`, those in "self.a = 1" instead. */
function assignedNames(code: string, ofSelf: boolean): string[] {
  const targets = (TARGETS.exec(code)?.[1] ?? "").split(",").map((target) => TARGET.exec(target.trim()));
  return targets.flatMap((target) => {
    const isWanted = target && Boolean(target[1]) === ofSelf && target[2] !== "_" && !BLOCK_KEYWORDS.includes(target[2]);
    return isWanted ? [target[2]] : [];
  });
}

/** Assigning to a name again doesn't declare it again. */
function addNew(scope: FileSymbol[], names: readonly string[], kind: string): void {
  for (const name of names) {
    if (!scope.some((symbol) => symbol.name === name)) {
      scope.push({ name, kind });
    }
  }
}
