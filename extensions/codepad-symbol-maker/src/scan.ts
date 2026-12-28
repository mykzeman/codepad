import type { FileSymbol } from "./references";
import { blanked, countBreaks, tokenize } from "./lines";
import { scanGdscript } from "./scanGdscript";
import { scanLua } from "./scanLua";
import { scanPython } from "./scanPython";

/** The C-family languages, which share one scanner. */
type BraceLanguage = "c" | "cpp" | "csharp" | "java";

export type ScannableLanguage = BraceLanguage | "gdscript" | "lua" | "python";

const SCANNABLE: readonly string[] = ["c", "cpp", "csharp", "java", "gdscript", "lua", "python"] satisfies ScannableLanguage[];

export function isScannableLanguage(languageId: string): languageId is ScannableLanguage {
  return SCANNABLE.includes(languageId);
}

/**
 * Finds the symbols a file declares, for when no language server is
 * installed for it (Codepad only bundles Kotlin's). It reads declarations by
 * shape rather than parsing the language: function bodies and initializers
 * are skipped, so locals and parameters are never listed, and anything it
 * doesn't recognise is left out rather than guessed at.
 */
export function scanSymbols(text: string, language: ScannableLanguage): FileSymbol[] {
  switch (language) {
    case "gdscript":
      return scanGdscript(text);
    case "lua":
      return scanLua(text);
    case "python":
      return scanPython(text);
    default:
      return scanBraces(text, language);
  }
}

/** A bracketed group is one item, so commas and semicolons inside it can't be mistaken for separators. */
interface Item {
  readonly text: string;
  readonly line: number;
  /** For "(" and "[": the tokens between the brackets. */
  readonly inner?: readonly string[];
}

/** A name and where it is. */
type Named = Pick<FileSymbol, "name" | "line">;

const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const TOKEN = /[\p{L}_$][\p{L}\p{N}_$]*|\d[\w.]*|::|\S/gu;
const CLOSERS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
const C_TYPES = { struct: "Struct", union: "Struct", enum: "Enum" };
const JAVA_TYPES = { class: "Class", record: "Class", interface: "Interface", enum: "Enum" };
const TYPES: Readonly<Record<BraceLanguage, Readonly<Record<string, string>>>> = {
  c: C_TYPES,
  cpp: { ...C_TYPES, class: "Class" },
  java: JAVA_TYPES,
  csharp: { ...JAVA_TYPES, struct: "Struct" },
};
/** DECLARE_DELEGATE(FOnDone) and its many variants, such as DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FOnHit, float, Damage). */
const UNREAL_DELEGATE = /^DECLARE_[A-Z_]*(?:DELEGATE|EVENT)(?:_|$)/;
const ACCESS_SPECIFIERS: readonly string[] = ["public", "protected", "private"];

/** Literals that the ordinary "..." pattern would misread. */
const SPECIAL_LITERALS: Readonly<Record<BraceLanguage, string>> = {
  c: "",
  cpp: String.raw`(?:u8|[uUL])?R"(?<raw>[^()\\\s]*)\([\s\S]*?\)\k<raw>"|`,
  java: String.raw`"""[\s\S]*?"""|`,
  csharp: String.raw`\$*(?<quotes>"{3,})[\s\S]*?\k<quotes>|(?:@\$?|\$@)"(?:""|[^"])*"|`,
};

function scanBraces(text: string, language: BraceLanguage): FileSymbol[] {
  let code = withoutCommentsAndLiterals(text, language);
  const macros: FileSymbol[] = [];
  if (language !== "java") {
    let line = 0;
    let counted = 0;
    code = code.replace(/^[ \t]*#(?:[^\n]*\\\r?\n)*[^\n]*/gm, (directive, offset: number) => {
      // A define with no value is an include guard or a flag, not something to reference.
      const define = /^[ \t]*#[ \t]*define[ \t]+(\w+)(?!\w)(?:\([^)]*\))?[ \t\\\r\n\v]*\S/.exec(directive);
      if (define && language !== "csharp") {
        line += countBreaks(code.slice(counted, offset));
        counted = offset;
        macros.push({ name: define[1], kind: "Macro", line });
      }
      return blanked(directive.replace(/\v/g, "\n"), "");
    });
  }
  const scanner = new Scanner(tokenize(code, TOKEN), language);
  return [...macros, ...scanner.scope()];
}

function withoutCommentsAndLiterals(text: string, language: BraceLanguage): string {
  const pattern = new RegExp(
    `/\\*[\\s\\S]*?\\*/|//[^\\n]*|${SPECIAL_LITERALS[language]}"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'`,
    "g",
  );
  // A literal still has to leave a token behind: an empty initializer would change a statement's shape.
  return text.replace(pattern, (match) => blanked(match, match.startsWith("/") ? " " : " 0 "));
}

class Scanner {
  private readonly tokens: readonly string[];
  private readonly lines: readonly number[];
  private position = 0;
  /** Java and C# declare everything inside types; C and C++ also have free functions and variables. */
  private readonly membersOnly: boolean;

  constructor(
    code: { readonly tokens: readonly string[]; readonly lines: readonly number[] },
    private readonly language: BraceLanguage,
  ) {
    this.tokens = code.tokens;
    this.lines = code.lines;
    this.membersOnly = language === "java" || language === "csharp";
  }

  /**
   * Reads declarations up to the end of the file, or past the "}" closing
   * `container`: a type's name, or "" for a block that isn't a type, such as
   * a namespace.
   */
  scope(container?: string): FileSymbol[] {
    const symbols: FileSymbol[] = [];
    let statement: Item[] = [];

    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token === "}") {
        this.position++;
        if (container !== undefined) {
          break;
        }
        statement = [];
      } else if (token === ";") {
        this.position++;
        symbols.push(...this.declaration(this.withoutTypeArguments(statement), container));
        statement = [];
      } else if (token === "{") {
        if (statement.some((item) => item.text === "=") && !this.isOperator(statement)) {
          this.group();
        } else {
          symbols.push(...this.block(this.withoutTypeArguments(statement), container));
          statement = [];
        }
      } else {
        this.item(statement, container);
      }
    }
    return symbols;
  }

  /** Adds the next token or group to a statement, dropping attributes, annotations and the like. */
  private item(statement: Item[], container?: string): void {
    const text = this.tokens[this.position];
    const line = this.lines[this.position];
    const next = this.tokens[this.position + 1];
    if (this.language === "java" && text === "@") {
      this.position++;
      if (next === "interface") {
        return;
      }
      this.position++;
      while (this.tokens[this.position] === ".") {
        this.position += 2;
      }
      if (this.tokens[this.position] === "(") {
        this.group();
      }
      return;
    }
    if (this.language === "csharp" && ((text === "[" && statement.length === 0) || text === "@")) {
      // [SerializeField], or the @ that lets a keyword be used as a name.
      if (text === "[") {
        this.group();
      } else {
        this.position++;
      }
      return;
    }
    if (this.language === "cpp" && this.skipCppDecoration(statement, text, next, container)) {
      return;
    }
    if (!this.membersOnly && (text === "__attribute__" || text === "__declspec" || (this.language === "cpp" && text === "alignas"))) {
      this.position++;
      if (this.tokens[this.position] === "(") {
        this.group();
      }
      return;
    }
    if (text === "(" || text === "[") {
      statement.push({ text, line, inner: this.group() });
      return;
    }
    this.position++;
    statement.push({ text, line });
  }

  /** Skips what can surround a C++ declaration without being part of it. */
  private skipCppDecoration(statement: readonly Item[], text: string, next: string | undefined, container?: string): boolean {
    const isFirst = statement.length === 0;
    if (text === "[" && next === "[") {
      this.group(); // [[nodiscard]]
    } else if (/^[A-Z][A-Z0-9_]*_API$/.test(text)) {
      this.position++; // Unreal's export macros: class MYGAME_API AHero
    } else if (isFirst && text === "template") {
      this.position++;
      let depth = 0;
      while (this.position < this.tokens.length) {
        const token = this.tokens[this.position];
        depth += token === "<" ? 1 : token === ">" ? -1 : 0;
        if (depth === 0 && token !== ">") {
          break;
        }
        if (Object.hasOwn(CLOSERS, token)) {
          this.group();
        } else {
          this.position++;
        }
        if (depth === 0) {
          break;
        }
      }
    } else if (isFirst && ACCESS_SPECIFIERS.includes(text) && next === ":") {
      this.position += 2;
    } else if (isFirst && next === "(" && text !== container && /^[A-Z][A-Z0-9_]+$/.test(text) && !UNREAL_DELEGATE.test(text)) {
      // UPROPERTY(...) and GENERATED_BODY() have no ";", so they'd run into the next declaration.
      this.position++;
      this.group();
    } else {
      return false;
    }
    return true;
  }

  /** Skips the bracketed group starting here and returns what's between the brackets. */
  private group(): string[] {
    const open = this.tokens[this.position];
    const close = CLOSERS[open];
    const start = this.position + 1;
    let depth = 0;
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position++];
      if (token === open) {
        depth++;
      } else if (token === close && --depth === 0) {
        return this.tokens.slice(start, this.position - 1);
      }
    }
    return this.tokens.slice(start);
  }

  /** Drops the <...> from types and names, so what's inside can't be taken for names, parameters or separators. */
  private withoutTypeArguments(statement: readonly Item[]): readonly Item[] {
    if (this.language === "c" || this.isOperator(statement)) {
      return statement;
    }
    const result: Item[] = [];
    for (let i = 0; i < statement.length; i++) {
      if (statement[i].text === "=") {
        // In a value, < may be a comparison.
        return [...result, ...statement.slice(i)];
      }
      const end = statement[i].text === "<" ? closingAngle(statement, i) : -1;
      if (end < 0) {
        result.push(statement[i]);
      } else {
        i = end;
      }
    }
    return result;
  }

  /** Overloaded operators can't be referenced by name, and their symbols would confuse everything else. */
  private isOperator(statement: readonly Item[]): boolean {
    return (this.language === "cpp" || this.language === "csharp") && statement.some((item) => item.text === "operator");
  }

  /** Handles a statement that ran into a "{": a type, a function, or something to skip. */
  private block(statement: readonly Item[], container?: string): FileSymbol[] {
    if (this.isOperator(statement)) {
      this.group();
      return [];
    }

    const type = this.typeHeader(statement);
    if (type) {
      const { name, kind, line } = type;
      this.position++;
      const children = kind === "Enum" ? this.enumBody(name) : this.scope(name ?? "(anonymous)");
      return this.membersOnly ? [{ name: name as string, kind, line, children }] : this.cType(statement, type, children, container);
    }

    const isNamespace = (this.language === "cpp" || this.language === "csharp") && statement.some((item) => item.text === "namespace");
    if (isNamespace || (!this.membersOnly && statement.length === 2 && statement[0].text === "extern")) {
      // Also extern "C" { ... }. What's inside is declared as if at the top level.
      this.position++;
      return this.scope("");
    }

    this.group();
    if (this.language === "csharp" && !container) {
      return []; // Top-level statements.
    }
    if (this.functionName(statement, container) !== undefined) {
      return this.functionSymbol(statement, container);
    }

    const last = statement.at(-1)?.text ?? "";
    if (this.language === "csharp" && statement.length > 1 && IDENTIFIER.test(last) && last !== "this") {
      return [{ name: last, line: statement[statement.length - 1].line, kind: statement.some((item) => item.text === "event") ? "Event" : "Property" }];
    }
    if (this.language === "cpp" && statement.length > 1 && IDENTIFIER.test(statement[0].text) && statement[0].text !== "friend") {
      return this.variables(statement, container); // int count{0};
    }
    return [];
  }

  /** The type a statement starts to declare, if it does. In C and C++ it may have no name. */
  private typeHeader(statement: readonly Item[]): { name?: string; kind: string; line?: number } | undefined {
    const types = TYPES[this.language];
    if (this.membersOnly) {
      const keyword = statement.findIndex((item, i) => {
        const next = statement[i + 1]?.text ?? "";
        // C#'s "record struct Point" has two keywords.
        return Object.hasOwn(types, item.text) && IDENTIFIER.test(next) && !(this.language === "csharp" && Object.hasOwn(types, next));
      });
      return keyword < 0 ? undefined : { ...named(statement[keyword + 1]), kind: types[statement[keyword].text] };
    }

    const keyword = statement.findIndex((item) => Object.hasOwn(types, item.text));
    // A C function can return a struct.
    if (keyword < 0 || this.functionName(statement) !== undefined) {
      return undefined;
    }
    let names = statement.slice(keyword + 1);
    if (this.language === "cpp") {
      const bases = names.findIndex((item) => item.text === ":");
      names = (bases < 0 ? names : names.slice(0, bases)).filter(
        (item) => item.text !== "final" && !Object.hasOwn(types, item.text), // enum class
      );
    }
    const name = this.language === "cpp" ? names.at(-1) : names[0];
    return { ...(name && IDENTIFIER.test(name.text) ? named(name) : {}), kind: types[statement[keyword].text] };
  }

  /** Reads an enum's constants, then the members Java allows after a ";". */
  private enumBody(tag?: string): FileSymbol[] {
    const constants: FileSymbol[] = [];
    let expectName = true;
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token === "}" || token === ";") {
        this.position++;
        return token === "}" ? constants : [...constants, ...this.scope(tag)];
      }
      if (token === ",") {
        expectName = true;
        this.position++;
      } else if (Object.hasOwn(CLOSERS, token)) {
        this.group();
      } else if (token === "@") {
        this.item([]);
      } else {
        if (expectName && IDENTIFIER.test(token)) {
          constants.push({ name: token, kind: "EnumMember", line: this.lines[this.position] });
          expectName = false;
        }
        this.position++;
      }
    }
    return constants;
  }

  /** Finishes "struct Tag { ... } name;", where the names after the body are variables, or types after typedef. */
  private cType(
    statement: readonly Item[],
    { name: tag, kind, line }: { readonly name?: string; readonly kind: string; readonly line?: number },
    children: FileSymbol[],
    container?: string,
  ): FileSymbol[] {
    const trailer: Item[] = [];
    while (this.position < this.tokens.length && this.tokens[this.position] !== ";") {
      if (this.tokens[this.position] === "{") {
        this.group();
      } else {
        this.item(trailer);
      }
    }
    this.position++;

    const names = declarators(trailer);
    if (statement[0].text === "typedef") {
      const aliases = names.filter(({ name }) => name !== tag);
      return tag !== undefined
        ? [{ name: tag, kind, line, children }, ...aliases.map((alias) => ({ ...alias, kind }))]
        : aliases.map((alias, i) => (i === 0 ? { ...alias, kind, children } : { ...alias, kind }));
    }
    const variables = names.map((name) => ({ ...name, kind: container ? "Field" : "Variable" }));
    // Without a tag there's no type to list, but its members are still used by name.
    return tag !== undefined ? [{ name: tag, kind, line, children }, ...variables] : [...variables, ...children];
  }

  /** A statement ending in ";". */
  private declaration(statement: readonly Item[], container?: string): FileSymbol[] {
    const first = statement[0]?.text;
    if (first === undefined || this.isOperator(statement)) {
      return [];
    }
    if (this.language === "csharp") {
      return this.csharpDeclaration(statement, container);
    }
    if (this.language === "java" && (first === "package" || first === "import")) {
      return [];
    }
    if (this.language === "cpp") {
      if (UNREAL_DELEGATE.test(first)) {
        const name = unrealDelegateName(first, statement[1]?.inner ?? []);
        return name !== undefined ? [{ name, kind: "Type", line: statement[0].line }] : [];
      }
      if (first === "using" && statement[2]?.text === "=") {
        return [{ ...named(statement[1]), kind: "Type" }];
      }
      if (["using", "namespace", "friend"].includes(first)) {
        return [];
      }
    }
    if (!this.membersOnly) {
      if (first === "typedef") {
        const name = this.functionName(statement);
        return (name !== undefined ? [name] : declarators(statement.slice(1))).map((n) => ({ ...n, kind: "Type" }));
      }
      const types = TYPES[this.language];
      if (Object.hasOwn(types, first) && (statement.length === 2 || (this.language === "cpp" && Object.hasOwn(types, statement[1].text)))) {
        return []; // Forward declaration.
      }
    }
    return this.functionName(statement, container) !== undefined
      ? this.functionSymbol(statement, container)
      : this.variables(statement, container);
  }

  private csharpDeclaration(statement: readonly Item[], container?: string): FileSymbol[] {
    const has = (text: string) => statement.some((item) => item.text === text);
    if (["using", "global", "namespace", "extern"].includes(statement[0].text) && !container) {
      return [];
    }
    if (has("delegate") && !has("=")) {
      const name = this.functionName(statement);
      return name !== undefined ? [{ ...name, kind: "Delegate" }] : [];
    }
    const type = this.typeHeader(statement); // record Point(int X, int Y);
    if (type?.name !== undefined) {
      return [{ ...type, name: type.name }];
    }
    if (!container) {
      return []; // Top-level statements.
    }
    if (this.functionName(statement, container) !== undefined) {
      return this.functionSymbol(statement, container);
    }
    const value = statement.findIndex((item) => item.text === "=");
    const isProperty = value > 0 && statement[value + 1]?.text === ">"; // int Half => size / 2;
    if (isProperty) {
      const name = statement[value - 1];
      return IDENTIFIER.test(name.text) ? [{ ...named(name), kind: "Property" }] : [];
    }
    // A tuple type's parentheses aren't a function pointer's.
    const end = value < 0 ? statement.length : value;
    const fields = statement.filter((item, i) => i >= end || item.text !== "(");
    return this.variables(fields, container).map((field) => (has("event") ? { ...field, kind: "Event" } : field));
  }

  private variables(statement: readonly Item[], container?: string): FileSymbol[] {
    // One item is a stray expression or macro call, not "type name".
    return statement.length < 2
      ? []
      : declarators(statement).map((name) => ({ ...name, kind: this.membersOnly || container ? "Field" : "Variable" }));
  }

  private functionSymbol(statement: readonly Item[], container?: string): FileSymbol[] {
    const parameters = this.parametersIndex(statement, container);
    if (parameters === undefined) {
      return [];
    }
    const symbol = named(statement[parameters - 1]);
    const { name } = symbol;
    if (this.membersOnly) {
      return [{ ...symbol, kind: name === container ? "Constructor" : "Method" }];
    }
    if (this.language === "cpp") {
      // Members can be defined outside their class: void Hero::jump() { ... }
      const before = statement[parameters - 2]?.text;
      const owner = before === "::" ? statement[parameters - 3]?.text : container;
      if (before === "~" || name === owner) {
        return [{ ...symbol, kind: "Constructor" }];
      }
      return [{ ...symbol, kind: owner ? "Method" : "Function" }];
    }
    return [{ ...symbol, kind: "Function" }];
  }

  private functionName(statement: readonly Item[], container?: string): Named | undefined {
    const parameters = this.parametersIndex(statement, container);
    return parameters === undefined ? undefined : named(statement[parameters - 1]);
  }

  /** Where a function's parameter list is, or undefined if the statement isn't a function's. */
  private parametersIndex(statement: readonly Item[], container?: string): number | undefined {
    const parameters = statement.findIndex((item, i) => {
      if (item.text !== "(") {
        return item.text === "=";
      }
      // In C#, (int, int) can also be a return type.
      const next = statement[i + 1]?.text ?? "";
      const isTuple = this.language === "csharp" && next !== "where" && (IDENTIFIER.test(next) || next === "?" || next === "[");
      return !isTuple;
    });
    if (parameters < 1 || statement[parameters].text === "=") {
      return undefined;
    }
    const name = statement[parameters - 1].text;
    // With no return type it's a constructor or, in C, a macro call.
    const isConstructor = this.language === "cpp" && name === container;
    if (!this.membersOnly && ((parameters < 2 && !isConstructor) || statement[parameters].inner?.[0] === "*")) {
      return undefined;
    }
    return IDENTIFIER.test(name) ? parameters : undefined;
  }
}

function named({ text, line }: Item): Named {
  return { name: text, line };
}

/** The first argument, or the second where the first is a return type or an event's owner. */
function unrealDelegateName(macro: string, tokens: readonly string[]): string | undefined {
  let skip = /_RetVal|_EVENT/.test(macro) ? 1 : 0;
  let depth = 0;
  for (const token of tokens) {
    if (skip === 0) {
      return IDENTIFIER.test(token) ? token : undefined;
    }
    depth += /^[<([]$/.test(token) ? 1 : /^[>)\]]$/.test(token) ? -1 : 0;
    if (token === "," && depth === 0) {
      skip--;
    }
  }
  return undefined;
}

/** The index of the ">" matching the "<" at `open`, or -1. */
function closingAngle(statement: readonly Item[], open: number): number {
  let depth = 0;
  for (let i = open; i < statement.length && statement[i].text !== "="; i++) {
    depth += statement[i].text === "<" ? 1 : statement[i].text === ">" ? -1 : 0;
    if (depth === 0) {
      return i;
    }
  }
  return -1;
}

/** The names in "int a, *b = 0, c[3]". The first part also holds the type, without any type arguments. */
function declarators(statement: readonly Item[]): Named[] {
  const parts: Item[][] = [[]];
  for (const item of statement) {
    if (item.text === ",") {
      parts.push([]);
    } else {
      parts[parts.length - 1].push(item);
    }
  }

  const names: Named[] = [];
  parts.forEach((part, index) => {
    const end = part.findIndex((item) => item.text === "=" || item.text === ":");
    const declarator = (end < 0 ? part : part.slice(0, end)).filter((item) => item.text !== "[");
    const pointer = declarator.find((item) => item.text === "(");
    if (pointer) {
      const name = pointer.inner?.[0] === "*" ? pointer.inner.find((token) => IDENTIFIER.test(token)) : undefined;
      if (name !== undefined) {
        names.push({ name, line: pointer.line });
      }
      return;
    }
    const name = declarator.at(-1);
    // After the first, a part is only a name. Anything else is the rest of a value, as in new HashMap<A, B>().
    const isWhole = index === 0 || declarator.every((item, i) => i === declarator.length - 1 || item.text === "*" || item.text === "const");
    if (name && IDENTIFIER.test(name.text) && isWhole) {
      names.push(named(name));
    }
  });
  return names;
}
