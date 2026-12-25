import type { FileSymbol } from "./references";

/**
 * Finds the symbols a C or Java file declares, for when no language server
 * is installed for it (Codepad bundles neither). It reads declarations by
 * shape rather than parsing the language: function bodies and initializers
 * are skipped, so locals and parameters are never listed, and anything it
 * doesn't recognise is left out rather than guessed at.
 */
export type ScannableLanguage = "c" | "java";

/** A bracketed group is one item, so commas and semicolons inside it can't be mistaken for separators. */
interface Item {
  readonly text: string;
  /** For "(" and "[": the tokens between the brackets. */
  readonly inner?: readonly string[];
}

const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const TOKEN = /[\p{L}_$][\p{L}\p{N}_$]*|\d[\w.]*|\S/gu;
const CLOSERS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
const C_TYPES: Readonly<Record<string, string>> = { struct: "Struct", union: "Struct", enum: "Enum" };
const JAVA_TYPES: Readonly<Record<string, string>> = { class: "Class", record: "Class", interface: "Interface", enum: "Enum" };

export function scanSymbols(text: string, language: ScannableLanguage): FileSymbol[] {
  let code = withoutCommentsAndLiterals(text, language);
  const macros: FileSymbol[] = [];
  if (language === "c") {
    code = code.replace(/^[ \t]*#(?:[^\n]*\\\r?\n)*[^\n]*/gm, (directive) => {
      // A define with no value is an include guard or a flag, not something to reference.
      const define = /^[ \t]*#[ \t]*define[ \t]+(\w+)(?!\w)(?:\([^)]*\))?[ \t\\\r\n]*\S/.exec(directive);
      if (define) {
        macros.push({ name: define[1], kind: "Macro" });
      }
      return "";
    });
  }
  const scanner = new Scanner(code.match(TOKEN) ?? [], language);
  return [...macros, ...scanner.scope()];
}

function withoutCommentsAndLiterals(text: string, language: ScannableLanguage): string {
  const textBlock = language === "java" ? '"""[\\s\\S]*?"""|' : "";
  const pattern = new RegExp(`/\\*[\\s\\S]*?\\*/|//[^\\n]*|${textBlock}"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'`, "g");
  // A literal still has to leave a token behind: an empty initializer would change a statement's shape.
  return text.replace(pattern, (match) => (match.startsWith("/") ? " " : " 0 "));
}

class Scanner {
  private position = 0;

  constructor(
    private readonly tokens: readonly string[],
    private readonly language: ScannableLanguage,
  ) {}

  /** Reads declarations up to the end of the file, or past the "}" closing `container`. */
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
        symbols.push(...this.declaration(statement, container));
        statement = [];
      } else if (token === "{") {
        if (statement.some((item) => item.text === "=")) {
          this.group();
        } else {
          symbols.push(...this.block(statement, container));
          statement = [];
        }
      } else {
        this.item(statement);
      }
    }
    return symbols;
  }

  /** Adds the next token or group to a statement, dropping attributes and annotations. */
  private item(statement: Item[]): void {
    const text = this.tokens[this.position];
    if (this.language === "java" && text === "@") {
      this.position++;
      if (this.tokens[this.position] === "interface") {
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
    if (this.language === "c" && (text === "__attribute__" || text === "__declspec")) {
      this.position++;
      if (this.tokens[this.position] === "(") {
        this.group();
      }
      return;
    }
    if (text === "(" || text === "[") {
      statement.push({ text, inner: this.group() });
      return;
    }
    this.position++;
    statement.push({ text });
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

  /** Handles a statement that ran into a "{": a type, a function, or something to skip. */
  private block(statement: readonly Item[], container?: string): FileSymbol[] {
    const isJava = this.language === "java";
    const types = isJava ? JAVA_TYPES : C_TYPES;
    const isFunction = functionName(statement, isJava) !== undefined;

    const keyword = statement.findIndex(
      (item, i) => Object.hasOwn(types, item.text) && (!isJava || IDENTIFIER.test(statement[i + 1]?.text ?? "")),
    );
    // A C function can return a struct; a Java record's header has parentheses too.
    if (keyword >= 0 && (isJava || !isFunction)) {
      const next = statement[keyword + 1]?.text;
      const tag = next !== undefined && IDENTIFIER.test(next) ? next : undefined;
      const kind = types[statement[keyword].text];
      this.position++;
      const children = kind === "Enum" ? this.enumBody(tag) : this.scope(tag ?? "(anonymous)");
      return isJava ? [{ name: tag as string, kind, children }] : this.cType(statement, tag, kind, children, container);
    }

    if (!isJava && statement.length === 2 && statement[0].text === "extern") {
      // extern "C" { ... } wraps ordinary top-level declarations.
      this.position++;
      return this.scope("");
    }

    this.group();
    return isFunction ? this.functionSymbol(statement, container) : [];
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
          constants.push({ name: token, kind: "EnumMember" });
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
    tag: string | undefined,
    kind: string,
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

    const names = declarators(trailer, false);
    if (statement[0].text === "typedef") {
      const aliases = names.filter((name) => name !== tag);
      return tag !== undefined
        ? [{ name: tag, kind, children }, ...aliases.map((name) => ({ name, kind }))]
        : aliases.map((name, i) => (i === 0 ? { name, kind, children } : { name, kind }));
    }
    const variables = names.map((name) => ({ name, kind: container ? "Field" : "Variable" }));
    // Without a tag there's no type to list, but its members are still used by name.
    return tag !== undefined ? [{ name: tag, kind, children }, ...variables] : [...variables, ...children];
  }

  /** A statement ending in ";". */
  private declaration(statement: readonly Item[], container?: string): FileSymbol[] {
    const isJava = this.language === "java";
    const first = statement[0]?.text;
    if (isJava && (first === "package" || first === "import")) {
      return [];
    }
    if (!isJava && first === "typedef") {
      const name = functionName(statement, false);
      return (name !== undefined ? [name] : declarators(statement.slice(1), false)).map((n) => ({ name: n, kind: "Type" }));
    }
    if (!isJava && statement.length === 2 && Object.hasOwn(C_TYPES, first)) {
      return []; // Forward declaration.
    }
    if (functionName(statement, isJava) !== undefined) {
      return this.functionSymbol(statement, container);
    }
    // One item is a stray expression or macro call, not "type name".
    return statement.length < 2
      ? []
      : declarators(statement, isJava).map((name) => ({ name, kind: isJava || container ? "Field" : "Variable" }));
  }

  private functionSymbol(statement: readonly Item[], container?: string): FileSymbol[] {
    const isJava = this.language === "java";
    const name = functionName(statement, isJava);
    if (name === undefined) {
      return [];
    }
    return [{ name, kind: isJava ? (name === container ? "Constructor" : "Method") : "Function" }];
  }
}

/** The name before a parameter list, or undefined if the statement isn't a function's. */
function functionName(statement: readonly Item[], isJava: boolean): string | undefined {
  const parameters = statement.findIndex((item) => item.text === "(" || item.text === "=");
  if (parameters < 1 || statement[parameters].text === "=") {
    return undefined;
  }
  // With no return type it's a Java constructor or, in C, a macro call.
  if (!isJava && (parameters < 2 || statement[parameters].inner?.[0] === "*")) {
    return undefined;
  }
  const name = statement[parameters - 1].text;
  return IDENTIFIER.test(name) ? name : undefined;
}

/** The names in "int a, *b = 0, c[3]". The first part also holds the type. */
function declarators(statement: readonly Item[], isJava: boolean): string[] {
  const parts: Item[][] = [[]];
  let angles = 0;
  let inValue = false;
  for (const item of statement) {
    // Commas in a type like Map<String, Integer> don't separate names. In a value, < may be a comparison.
    if (isJava && !inValue && parts.length === 1) {
      angles += item.text === "<" ? 1 : item.text === ">" ? -1 : 0;
    }
    if (item.text === "," && angles === 0) {
      parts.push([]);
    } else {
      inValue ||= item.text === "=";
      parts[parts.length - 1].push(item);
    }
  }

  const names: string[] = [];
  parts.forEach((part, index) => {
    const end = part.findIndex((item) => item.text === "=" || item.text === ":");
    const declarator = (end < 0 ? part : part.slice(0, end)).filter((item) => item.text !== "[");
    const pointer = declarator.find((item) => item.text === "(");
    if (pointer) {
      const name = pointer.inner?.[0] === "*" ? pointer.inner.find((token) => IDENTIFIER.test(token)) : undefined;
      if (name !== undefined) {
        names.push(name);
      }
      return;
    }
    const name = declarator.at(-1)?.text;
    // After the first, a part is only a name. Anything else is the rest of a value, as in new HashMap<A, B>().
    const isWhole = index === 0 || declarator.every((item, i) => i === declarator.length - 1 || item.text === "*" || item.text === "const");
    if (name !== undefined && IDENTIFIER.test(name) && isWhole) {
      names.push(name);
    }
  });
  return names;
}
