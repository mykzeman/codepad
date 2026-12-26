import type * as ast from "./ast";
import { findUnclosedComment, readString, tokenize, type Token } from "./lexer";

export interface SyntaxError {
  readonly message: string;
  /** Offsets into the source, end exclusive. */
  readonly start: number;
  readonly end: number;
}

export interface ParseResult {
  readonly file: ast.KotlinFile;
  /** In source order. */
  readonly errors: readonly SyntaxError[];
}

export interface ParseOptions {
  /** A .kts file, where statements are allowed at the top level. */
  readonly isScript?: boolean;
}

/**
 * Parses a Kotlin file into a syntax tree and lists its syntax errors. Never
 * throws. After an error it carries on at the next statement, reporting at
 * most one error per statement, since the rest are usually its fallout.
 *
 * Where the language is lenient, so is this: it follows what the Kotlin
 * compiler's own parser accepts, as a false error is worse than a missed one.
 */
export function parseKotlin(source: string, { isScript = false }: ParseOptions = {}): ParseResult {
  try {
    const errors: SyntaxError[] = [];
    const file = new Parser(source, tokenize(source), source.length, errors).parseFile(isScript);
    const comment = findUnclosedComment(source);
    if (comment !== undefined) {
      // It hid whatever comes next, so any other complaints are its doing.
      errors.length = 0;
      errors.push({ message: "This comment is never closed. Add '*/' where it ends.", start: comment, end: comment + 2 });
    }
    return { file, errors: errors.sort((a, b) => a.start - b.start) };
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    // Nested too deeply for the call stack.
    return {
      file: { kind: "file", start: 0, end: source.length, annotations: [], packageName: [], imports: [], statements: [] },
      errors: [],
    };
  }
}

const MODIFIERS = new Set([
  "abstract", "actual", "annotation", "companion", "const", "crossinline", "data", "enum", "expect", "external",
  "final", "infix", "inline", "inner", "internal", "lateinit", "noinline", "open", "operator", "override",
  "private", "protected", "public", "reified", "sealed", "suspend", "tailrec", "value", "vararg",
]);

const DECLARATION_KEYWORDS = new Set(["class", "interface", "object", "fun", "val", "var", "typealias"]);

/** Keywords that begin a statement, so meeting one on a new line means the previous statement was left unfinished. */
const STATEMENT_KEYWORDS = new Set([
  ...DECLARATION_KEYWORDS, "return", "if", "for", "while", "do", "when", "try", "throw", "break", "continue",
]);

const EXPRESSION_KEYWORDS = new Set([
  "if", "when", "try", "for", "while", "do", "return", "throw", "break", "continue", "this", "super", "null", "true",
  "false", "object", "fun",
]);
const EXPRESSION_OPERATORS = new Set(["(", "{", "[", "-", "+", "++", "--", "!", "!!", "::", "@"]);

const CLOSERS = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);

const ASSIGNMENTS = new Set(["=", "+=", "-=", "*=", "/=", "%="]);

/** A line can start with these and still belong to the one before. */
const CONTINUES_LINE = new Set([".", "?.", "?:", "&&", "||", "as"]);

/** Binary operators from loosest to tightest. `null` is any name, as in `a to b`. */
const PRECEDENCE: readonly (ReadonlySet<string> | null)[] = [
  new Set(["||"]),
  new Set(["&&"]),
  new Set(["==", "!=", "===", "!=="]),
  new Set(["<", ">", "<=", ">="]),
  new Set(["in", "!in", "is", "!is"]),
  new Set(["?:"]),
  null,
  new Set(["..", "..<"]),
  new Set(["+", "-"]),
  new Set(["*", "/", "%"]),
  new Set(["as", "as?"]),
];

interface Header {
  readonly receiver?: ast.TypeNode;
  readonly name?: ast.Name;
}

interface Operator {
  readonly text: string;
  /** How many tokens it is made of: ">=" and "!in" are two. */
  readonly length: number;
}

class Parser {
  private pos = 0;
  private readonly eof: Token;
  /** Off inside "(" and "[", where a line break doesn't end anything. */
  private newlinesMatter = true;
  /** Set for `class A : B by c {`, where the brace opens the class body. */
  private noTrailingLambda = false;
  /** Token index where "{" is a branch or loop body rather than a lambda. */
  private blockAt = -1;
  /** An error was reported in this statement, so keep quiet until the next. */
  private failed = false;
  private reportedBrace = false;

  constructor(
    private readonly source: string,
    private readonly tokens: readonly Token[],
    end: number,
    private readonly errors: SyntaxError[],
  ) {
    this.eof = { kind: "operator", text: "", start: end, end, newlineBefore: true };
  }

  parseFile(isScript: boolean): ast.KotlinFile {
    const annotations: ast.Annotation[] = [];
    while (this.at("@") && this.text(1) === "file" && this.text(2) === ":") {
      annotations.push(...this.annotation());
    }
    let packageName: ast.Name[] = [];
    // Annotations may come before `package`.
    const resume = this.pos;
    this.modifiers();
    if (this.at("package")) {
      this.pos++;
      packageName = this.path("Expected a package name after 'package'").path;
      this.endStatement();
    } else {
      this.pos = resume;
    }
    const imports: ast.Import[] = [];
    while (this.atImport() || this.at(";")) {
      if (this.at(";")) {
        this.pos++;
      } else {
        this.failed = false;
        imports.push(this.importStatement());
        this.endStatement();
      }
    }
    const statements: ast.Statement[] = [];
    while (!this.atEnd()) {
      statements.push(...(isScript ? this.statements() : this.members("file")));
      if (this.at("}")) {
        this.failed = false;
        this.errorAt(this.pos, "This '}' has no matching '{'");
        this.pos++;
      }
    }
    return { kind: "file", start: 0, end: this.eof.end, annotations, packageName, imports, statements };
  }

  /** Parses the code of a `${...}` template, which is all of the tokens. */
  parseTemplate(): ast.Expression {
    const expression = this.expression();
    if (!this.atEnd()) {
      this.unexpected();
    }
    return expression;
  }

  private atImport(): boolean {
    return this.at("import") && this.peek().kind === "identifier" && (this.peek(1).kind === "identifier" || this.peek(1).newlineBefore);
  }

  private importStatement(): ast.Import {
    const start = this.pos++;
    const { path, isWildcard } = this.path("Expected what to import, like 'kotlin.math.sqrt'");
    let alias: ast.Name | undefined;
    if (this.at("as")) {
      this.pos++;
      alias = this.name("Expected a name after 'as'");
    }
    return { ...this.span(start), path, isWildcard, alias };
  }

  private path(message: string): { path: ast.Name[]; isWildcard: boolean } {
    const path: ast.Name[] = [];
    for (;;) {
      if (path.length > 0 && this.at("*")) {
        this.pos++;
        return { path, isWildcard: true };
      }
      if (this.peek().newlineBefore) {
        this.expected(path.length > 0 ? "Expected a name after '.'" : message);
        return { path, isWildcard: false };
      }
      const name = this.name(path.length > 0 ? "Expected a name after '.'" : message);
      if (!name) {
        return { path, isWildcard: false };
      }
      path.push(name);
      if (!this.at(".")) {
        return { path, isWildcard: false };
      }
      this.pos++;
    }
  }

  // --- Declarations ---

  /** Parses declarations up to a "}" or the end. */
  private members(place: "file" | "class"): ast.Statement[] {
    const members: ast.Statement[] = [];
    while (!this.atEnd() && !this.at("}")) {
      if (this.at(";")) {
        this.pos++;
        continue;
      }
      this.failed = false;
      const start = this.pos;
      const declaration = this.declaration(place);
      if (declaration) {
        members.push(declaration);
        if (declaration.kind === "property" || this.failed) {
          this.endStatement();
        }
      } else {
        this.notADeclaration(place, start);
        this.skipLine();
      }
      if (this.pos === start) {
        this.pos++;
      }
    }
    return members;
  }

  private notADeclaration(place: "file" | "class", start: number): void {
    if (this.pos > start) {
      this.expected("Expected a declaration here, like 'fun', 'val' or 'class'");
    } else if (this.atImport() || this.at("package")) {
      this.errorAt(this.pos, `'${this.text()}' has to come before the rest of the code`);
    } else if (this.startsExpression()) {
      this.errorAt(
        this.pos,
        place === "file"
          ? "Expected a declaration here, like 'fun', 'val' or 'class'. Other code goes inside a function."
          : "Expected a class member here, like 'fun' or 'val'. Other code goes inside a function or 'init { }'.",
      );
    } else {
      this.unexpected();
    }
  }

  /** Returns undefined if there is no declaration here, leaving the position after any modifiers. */
  private declaration(place: "file" | "class" | "local"): ast.Declaration | undefined {
    const start = this.pos;
    const modifiers = this.modifiers();
    switch (this.text()) {
      case "class":
      case "interface":
        return this.classDeclaration(start, modifiers);
      case "fun":
        if (this.text(1) === "interface") {
          this.pos++;
          return this.classDeclaration(start, modifiers);
        }
        return this.functionDeclaration(start, modifiers, true);
      case "object":
        return this.objectDeclaration(start, modifiers);
      case "val":
      case "var":
        return this.propertyDeclaration(start, modifiers, place !== "local");
      case "typealias":
        return this.typeAlias(start, modifiers);
      case "constructor":
        return place === "class" ? this.secondaryConstructor(start, modifiers) : undefined;
      case "init":
        if (place !== "class" || !this.isText(1, "{")) {
          return undefined;
        }
        this.pos++;
        return { kind: "initializer", ...modifiers, body: this.block(), ...this.span(start) };
      default:
        return undefined;
    }
  }

  private classDeclaration(start: number, modifiers: ast.Modifiers): ast.ClassDeclaration {
    const isInterface = this.at("interface");
    const isEnum = modifiers.modifiers.includes("enum");
    const keyword = this.text();
    this.pos++;
    const name = this.name(`Expected a name after '${keyword}'`);
    const typeParameters = this.typeParameters();

    let parameters: ast.Parameter[] | undefined;
    // The constructor may be spelled out, as in `@Inject internal constructor(...)`.
    const isSpelledOut = this.lookAhead(() => (this.skipModifiers(), this.at("constructor")));
    if (isSpelledOut) {
      this.modifiers();
      this.pos++;
    }
    if (isSpelledOut || this.at("(")) {
      parameters = this.parameters({ typeRequired: true });
    }
    const supertypes = this.supertypes();
    this.whereClause(typeParameters);
    const { bodyStart, entries, members } = this.at("{") ? this.classBody(isEnum) : { bodyStart: undefined, entries: [], members: [] };
    return {
      kind: "class", ...modifiers, isInterface, name, typeParameters, parameters, supertypes, bodyStart, entries, members,
      ...this.span(start),
    };
  }

  private classBody(isEnum: boolean): { bodyStart: number; entries: ast.EnumEntry[]; members: ast.Statement[] } {
    const bodyStart = this.peek().start;
    return this.braces(() => ({ bodyStart, entries: isEnum ? this.enumEntries() : [], members: this.members("class") }));
  }

  private enumEntries(): ast.EnumEntry[] {
    const entries: ast.EnumEntry[] = [];
    while (!this.atEnd() && !this.at("}")) {
      if (this.at(";")) {
        this.pos++;
        break;
      }
      this.failed = false;
      const start = this.pos;
      const isEntry = this.lookAhead(() => {
        this.skipModifiers();
        const next = this.peek(1);
        return (
          this.peek().kind === "identifier" &&
          (next.newlineBefore || [",", ";", "(", "{", "}"].includes(next.text) || DECLARATION_KEYWORDS.has(next.text))
        );
      });
      if (!isEntry) {
        if (entries.length > 0 && this.text(-1) !== ",") {
          this.expected("Expected ';' after the last enum entry");
        }
        break;
      }
      const modifiers = this.modifiers();
      const name = this.takeName();
      const args = this.at("(") ? this.arguments() : [];
      const members = this.at("{") ? this.classBody(false).members : [];
      entries.push({ ...modifiers, name, arguments: args, members, ...this.span(start) });
      if (this.at(",")) {
        this.pos++;
      } else if (this.peek().kind === "identifier" && !this.startsDeclaration()) {
        this.expected("Expected ',' between enum entries");
      }
    }
    return entries;
  }

  private supertypes(): ast.Supertype[] {
    const supertypes: ast.Supertype[] = [];
    if (!this.at(":")) {
      return supertypes;
    }
    do {
      const start = ++this.pos;
      const type = this.type("Expected a class or interface name");
      const args = this.at("(") && !this.peek().newlineBefore ? this.arguments() : undefined;
      let delegate: ast.Expression | undefined;
      if (this.at("by")) {
        this.pos++;
        const outer = this.noTrailingLambda;
        this.noTrailingLambda = true;
        delegate = this.expression();
        this.noTrailingLambda = outer;
      }
      supertypes.push({ type, arguments: args, delegate, ...this.span(start) });
    } while (this.at(","));
    return supertypes;
  }

  private objectDeclaration(start: number, modifiers: ast.Modifiers): ast.ObjectDeclaration {
    this.pos++;
    const hasName = this.peek().kind === "identifier" && !this.peek().newlineBefore;
    const name = hasName ? this.takeName() : undefined;
    if (!name && !modifiers.modifiers.includes("companion")) {
      this.expected("Expected a name after 'object'");
    }
    const supertypes = this.supertypes();
    const { bodyStart, members } = this.at("{") ? this.classBody(false) : { bodyStart: undefined, members: [] };
    return { kind: "object", ...modifiers, name, supertypes, bodyStart, members, ...this.span(start) };
  }

  private functionDeclaration(start: number, modifiers: ast.Modifiers, nameRequired: boolean): ast.FunctionDeclaration {
    this.pos++;
    const typeParameters = this.typeParameters();
    const { receiver, name } = this.callableHeader();
    if (!name && nameRequired) {
      this.missingName("Expected a function name after 'fun'");
    }
    // `fun name<T>()` is how it was once written.
    this.typeParameters();
    let parameters: ast.Parameter[] = [];
    if (this.at("(")) {
      parameters = this.parameters({ typeRequired: name !== undefined });
    } else {
      this.expected("Expected '(' and ')' after the function name, even with no parameters");
    }
    const returnType = this.optionalType("Expected a return type after ':'");
    this.whereClause(typeParameters);
    const body = this.functionBody();
    return { kind: "function", ...modifiers, typeParameters, receiver, name, parameters, returnType, body, ...this.span(start) };
  }

  private functionBody(): ast.Expression | undefined {
    if (this.at("=")) {
      this.pos++;
      return this.expression();
    }
    return this.at("{") ? this.block() : undefined;
  }

  private secondaryConstructor(start: number, modifiers: ast.Modifiers): ast.ConstructorDeclaration {
    this.pos++;
    const parameters = this.parameters({ typeRequired: true });
    let delegateArguments: ast.Argument[] = [];
    if (this.at(":")) {
      this.pos++;
      if (this.at("this") || this.at("super")) {
        this.pos++;
        delegateArguments = this.arguments();
      } else {
        this.expected("Expected 'this(...)' or 'super(...)' after ':'");
      }
    }
    const body = this.at("{") ? this.block() : undefined;
    return { kind: "constructor", ...modifiers, parameters, delegateArguments, body, ...this.span(start) };
  }

  private propertyDeclaration(start: number, modifiers: ast.Modifiers, hasAccessors: boolean): ast.PropertyDeclaration {
    const keyword = this.text();
    this.pos++;
    const typeParameters = this.typeParameters();
    let receiver: ast.TypeNode | undefined;
    let variable: ast.Variable;
    if (this.at("(") && this.atDestructuring()) {
      variable = this.destructuring();
    } else {
      const variableStart = this.pos;
      const header = this.callableHeader();
      receiver = header.receiver;
      if (!header.name) {
        this.missingName(`Expected a name after '${keyword}'`);
      }
      const type = this.optionalType();
      variable = { name: header.name, type, ...this.span(variableStart) };
    }
    this.whereClause(typeParameters);
    let initializer: ast.Expression | undefined;
    let delegate: ast.Expression | undefined;
    if (this.at("=")) {
      this.pos++;
      initializer = this.expression();
    } else if (this.at("by")) {
      this.pos++;
      delegate = this.expression();
    }
    const accessors = hasAccessors ? this.accessors() : [];
    return {
      kind: "property", ...modifiers, isMutable: keyword === "var", typeParameters, receiver, variable, initializer, delegate,
      accessors, ...this.span(start),
    };
  }

  private accessors(): ast.Accessor[] {
    const accessors: ast.Accessor[] = [];
    for (;;) {
      const resume = this.pos;
      if (this.at(";")) {
        this.pos++;
      }
      const start = this.pos;
      const isBare = () => this.peek(1).newlineBefore || this.isText(1, ";") || this.isText(1, "}");
      const isAccessor = this.lookAhead(() => {
        this.skipModifiers();
        return (this.at("get") || this.at("set")) && (isBare() || this.isText(1, "("));
      });
      if (!isAccessor) {
        this.pos = resume;
        return accessors;
      }
      const modifiers = this.modifiers();
      const hasParameters = !isBare();
      const name = this.takeName();
      let parameters: ast.Parameter[] = [];
      let body: ast.Expression | undefined;
      if (hasParameters) {
        parameters = this.parameters({ typeRequired: false });
        this.optionalType();
        body = this.functionBody();
        if (!body) {
          this.expected(`Expected '=' or '{ }' after '${name.text}(...)'`);
        }
      }
      accessors.push({ ...modifiers, name, parameters, body, ...this.span(start) });
    }
  }

  private typeAlias(start: number, modifiers: ast.Modifiers): ast.TypeAliasDeclaration {
    this.pos++;
    const name = this.name("Expected a name after 'typealias'");
    const typeParameters = this.typeParameters();
    let type: ast.TypeNode | undefined;
    if (this.at("=")) {
      this.pos++;
      type = this.type("Expected a type after '='");
    } else {
      this.expected("Expected '=' and the type this name stands for");
    }
    return { kind: "typeAlias", ...modifiers, name, typeParameters, type, ...this.span(start) };
  }

  /** Reads `name`, or a receiver and name as in `Map<K, V>?.name` and `(() -> Unit).name`. */
  private callableHeader(): Header {
    const resume = this.pos;
    this.annotations();
    if (this.at("(")) {
      const receiver = this.attempt(() => this.nullable(this.pos, this.typeAtom("")), () => this.at(".") || this.at("?."));
      if (!receiver) {
        this.pos = resume;
        return {}; // Parameters of an anonymous function, not a receiver.
      }
      this.pos++;
      return { receiver, name: this.at("(") ? undefined : this.name("Expected a name after '.'") };
    }
    const start = this.pos;
    const parts: { name: ast.Name; typeArguments: ast.TypeArgument[] }[] = [];
    let isNullable = false;
    let end = 0;
    const receiver = (): ast.TypeNode | undefined => {
      if (parts.length === 0) {
        return undefined;
      }
      const type: ast.UserType = { kind: "userType", parts, start: this.tokens[start].start, end };
      return isNullable ? { kind: "nullableType", type, start: type.start, end: type.end } : type;
    };
    for (;;) {
      if (parts.length > 0 && this.at("(")) {
        return { receiver: receiver() };
      }
      if (this.peek().kind !== "identifier" || (parts.length === 0 && this.peek().newlineBefore && this.startsDeclaration())) {
        const found = receiver();
        if (parts.length > 0) {
          this.expected("Expected a name after '.'");
        }
        return { receiver: found };
      }
      const beforeName = this.pos;
      const name = this.takeName();
      const typeArguments = this.at("<") ? (this.attempt(() => this.typeArguments()) ?? []) : [];
      const isReceiver = this.at(".") || this.at("?.") || this.at("?");
      if (!isReceiver) {
        if (typeArguments.length > 0) {
          this.pos = beforeName + 1; // `fun name<T>()`
        }
        return { receiver: receiver(), name };
      }
      parts.push({ name, typeArguments });
      while (this.at("?")) {
        isNullable = true;
        this.pos++;
      }
      isNullable ||= this.at("?.");
      end = this.at("?.") ? this.peek().start + 1 : this.tokens[this.pos - 1].end;
      if (!this.at(".") && !this.at("?.")) {
        this.expected("Expected '.' and a name");
        return { receiver: receiver() };
      }
      this.pos++;
    }
  }

  private typeParameters(): ast.TypeParameter[] {
    const parameters: ast.TypeParameter[] = [];
    if (!this.at("<")) {
      return parameters;
    }
    const open = this.pos++;
    if (this.at(">")) {
      this.errorAt(this.pos, "Expected a type parameter name, like 'T', between '<' and '>'");
    }
    while (!this.atEnd() && !this.at(">")) {
      const start = this.pos;
      this.modifiers();
      while ((this.at("in") || this.at("out")) && this.peek(1).kind === "identifier") {
        this.pos++;
        this.modifiers();
      }
      const name = this.name("Expected a type parameter name, like 'T'");
      if (!name) {
        break;
      }
      const bound = this.optionalType();
      parameters.push({ name, bound, ...this.span(start) });
      if (!this.at(",")) {
        break;
      }
      this.pos++;
    }
    this.close(">", open);
    return parameters;
  }

  /** Gives type parameters the bounds that `where T : Bound` adds. */
  private whereClause(typeParameters: ast.TypeParameter[]): void {
    if (!this.at("where") || !(this.peek(1).kind === "identifier" || this.isText(1, "@"))) {
      return;
    }
    do {
      this.pos++;
      this.annotations();
      const name = this.name("Expected a type parameter name");
      if (this.at(":")) {
        this.pos++;
        const bound = this.type();
        const index = typeParameters.findIndex((p) => p.name.text === name?.text && !p.bound);
        if (index !== -1) {
          typeParameters[index] = { ...typeParameters[index], bound };
        }
      } else {
        this.expected("Expected ':' and a type");
      }
    } while (this.at(","));
  }

  /** The declared parameters between "(" and ")". */
  private parameters({ typeRequired }: { typeRequired: boolean }): ast.Parameter[] {
    const parameters: ast.Parameter[] = [];
    this.parentheses(() => {
      while (!this.atEnd() && !this.at(")")) {
        const start = this.pos;
        const modifiers = this.modifiers();
        const isMutable = this.at("var");
        const isProperty = isMutable || this.at("val");
        if (isProperty) {
          this.pos++;
        }
        const name = this.name("Expected a parameter name");
        if (!name) {
          return;
        }
        const type = this.optionalType();
        if (!type && typeRequired) {
          this.expected(`Expected a type for this parameter, like '${name.text}: Int'`);
        }
        let defaultValue: ast.Expression | undefined;
        if (this.at("=")) {
          this.pos++;
          defaultValue = this.expression();
        }
        parameters.push({ ...modifiers, isProperty, isMutable, name, type, defaultValue, ...this.span(start) });
        if (!this.at(",")) {
          return;
        }
        this.pos++;
      }
    });
    return parameters;
  }

  /** Tells `val (a, b) = pair` from an extension property on a parenthesised type. */
  private atDestructuring(): boolean {
    return this.lookAhead(() => {
      this.skipGroup();
      return !this.at(".") && !this.at("?.") && !this.at("?");
    });
  }

  private destructuring(): ast.Variable {
    const start = this.pos;
    const components: ast.Variable[] = [];
    this.parentheses(() => {
      while (!this.atEnd() && !this.at(")")) {
        const componentStart = this.pos;
        this.modifiers();
        const name = this.name("Expected a variable name");
        if (!name) {
          return;
        }
        const type = this.optionalType();
        components.push({ name, type, ...this.span(componentStart) });
        if (!this.at(",")) {
          return;
        }
        this.pos++;
      }
    });
    return { components, ...this.span(start) };
  }

  // --- Modifiers and annotations ---

  private modifiers(): ast.Modifiers {
    const annotations: ast.Annotation[] = [];
    const modifiers: string[] = [];
    for (;;) {
      if (this.at("@")) {
        annotations.push(...this.annotation());
      } else if (this.atModifier()) {
        modifiers.push(this.text());
        this.pos++;
      } else if (this.atContextParameters()) {
        this.pos++;
        this.functionTypeParameters();
      } else {
        return { annotations, modifiers };
      }
    }
  }

  /** Modifiers are legal names too: `value` is one in `value class A`, but not in `set(value)` or `value in xs`. */
  private atModifier(): boolean {
    const next = this.peek(1);
    return (
      this.peek().kind === "identifier" &&
      MODIFIERS.has(this.text()) &&
      (next.kind === "identifier" || next.text === "@" || DECLARATION_KEYWORDS.has(next.text))
    );
  }

  /** `context(Logger) fun ...`, unless it's a call to a function of that name. */
  private atContextParameters(): boolean {
    return (
      this.at("context") &&
      this.isText(1, "(") &&
      this.lookAhead(() => {
        this.pos++;
        this.skipGroup();
        return this.at("@") || this.atModifier() || DECLARATION_KEYWORDS.has(this.text());
      })
    );
  }

  /** At a declaration, perhaps after modifiers. */
  private startsDeclaration(): boolean {
    return this.lookAhead(() => {
      this.skipModifiers();
      return DECLARATION_KEYWORDS.has(this.text());
    });
  }

  /** Like modifiers(), for looking past them: never reports, and doesn't parse annotation arguments. */
  private skipModifiers(): void {
    for (;;) {
      if (this.atModifier()) {
        this.pos++;
      } else if (this.atContextParameters()) {
        this.pos++;
        this.skipGroup();
      } else if (this.at("@")) {
        this.pos += this.isText(2, ":") ? 3 : 1;
        if (this.at("[")) {
          this.skipGroup();
          continue;
        }
        while (this.peek().kind === "identifier" && this.isText(1, ".")) {
          this.pos += 2;
        }
        if (this.peek().kind === "identifier") {
          this.pos++;
        }
        if (this.at("<") && this.isAdjacent(0)) {
          this.attempt(() => this.typeArguments());
        }
        if (this.at("(") && this.isAdjacent(0)) {
          this.skipGroup();
        }
      } else {
        return;
      }
    }
  }

  private annotations(): ast.Annotation[] {
    const annotations: ast.Annotation[] = [];
    while (this.at("@")) {
      annotations.push(...this.annotation());
    }
    return annotations;
  }

  /** Reads `@Name(...)`, or the several in `@[A B]`. */
  private annotation(): ast.Annotation[] {
    const start = this.pos++;
    let target: string | undefined;
    if (this.peek().kind === "identifier" && this.isText(1, ":") && this.isAdjacent(1)) {
      target = this.text();
      this.pos += 2;
    }
    if (this.at("[")) {
      this.pos++;
      const annotations: ast.Annotation[] = [];
      while (this.peek().kind === "identifier") {
        annotations.push(this.annotationBody(this.pos, target));
      }
      this.close("]", start);
      return annotations;
    }
    return [this.annotationBody(start, target)];
  }

  private annotationBody(start: number, target: string | undefined): ast.Annotation {
    const path: ast.Name[] = [];
    // A name on the next line belongs to something else.
    const isEmpty = this.text(-1) === "@" && !this.isAdjacent(0);
    if (isEmpty) {
      this.errorAt(this.pos - 1, "Expected an annotation name right after '@'");
    }
    const first = isEmpty ? undefined : this.name("Expected an annotation name after '@'");
    if (first) {
      path.push(first);
      while (this.at(".") && this.peek(1).kind === "identifier") {
        this.pos++;
        path.push(this.takeName());
      }
      if (this.at("<") && this.isAdjacent(0)) {
        this.typeArguments();
      }
    }
    // `@A (x)` with a space annotates a parenthesised type; `@A(x)` has arguments.
    const args = first && this.at("(") && this.isAdjacent(0) ? this.arguments() : [];
    return { target, path, arguments: args, ...this.span(start) };
  }

  // --- Types ---

  private optionalType(message?: string): ast.TypeNode | undefined {
    if (!this.at(":")) {
      return undefined;
    }
    this.pos++;
    return this.type(message);
  }

  private type(message = "Expected a type here"): ast.TypeNode {
    const start = this.pos;
    this.annotations();
    if (this.at("context") && this.isText(1, "(")) {
      this.pos++;
      this.functionTypeParameters();
    }
    if (this.at("suspend") && (this.peek(1).kind === "identifier" || this.isText(1, "(") || this.isText(1, "@"))) {
      this.pos++;
      this.annotations();
    }
    let type = this.nullable(start, this.typeAtom(message));
    // `String.(Int) -> Unit`. "?." is a "?" and a "." here.
    while ((this.at(".") || this.at("?.")) && this.isText(1, "(")) {
      this.pos++;
      type = this.nullable(start, this.functionType(start, type));
    }
    if (this.at("&") && !this.isNewline()) {
      this.pos++;
      type = { kind: "intersectionType", left: type, right: this.type(), ...this.span(start) };
    }
    return type;
  }

  private nullable(start: number, type: ast.TypeNode): ast.TypeNode {
    while (this.at("?") && !this.isNewline()) {
      this.pos++;
      type = { kind: "nullableType", type, ...this.span(start) };
    }
    return type;
  }

  private typeAtom(message: string): ast.TypeNode {
    const start = this.pos;
    if (this.at("(")) {
      return this.functionType(start);
    }
    if (this.peek().kind !== "identifier") {
      this.expected(message);
      return this.missing();
    }
    const parts: { name: ast.Name; typeArguments: ast.TypeArgument[] }[] = [];
    for (;;) {
      const name = this.takeName();
      const typeArguments = this.at("<") && !this.isNewline() ? this.typeArguments() : [];
      parts.push({ name, typeArguments });
      if (!this.at(".") || this.peek(1).kind !== "identifier") {
        return { kind: "userType", parts, ...this.span(start) };
      }
      this.pos++;
    }
  }

  /** `(A, B) -> C`, or if it isn't a function type after all, the type in parentheses. */
  private functionType(start: number, receiver?: ast.TypeNode): ast.TypeNode {
    const parameters = this.functionTypeParameters();
    if (this.at("->")) {
      this.pos++;
      return { kind: "functionType", receiver, parameters, returnType: this.type("Expected a return type after '->'"), ...this.span(start) };
    }
    if (parameters.length === 1 && !receiver && !parameters[0].name) {
      return parameters[0].type;
    }
    this.expected("Expected '->' and a return type");
    return this.missing();
  }

  private functionTypeParameters(): { name?: ast.Name; type: ast.TypeNode }[] {
    const parameters: { name?: ast.Name; type: ast.TypeNode }[] = [];
    this.parentheses(() => {
      while (!this.atEnd() && !this.at(")")) {
        this.modifiers();
        let name: ast.Name | undefined;
        if (this.peek().kind === "identifier" && this.isText(1, ":")) {
          name = this.takeName();
          this.pos++;
        }
        parameters.push({ name, type: this.type() });
        if (!this.at(",")) {
          return;
        }
        this.pos++;
      }
    });
    return parameters;
  }

  private typeArguments(): ast.TypeArgument[] {
    const open = this.pos++;
    const typeArguments: ast.TypeArgument[] = [];
    if (this.at(">")) {
      this.errorAt(this.pos, "Expected a type between '<' and '>'");
    }
    while (!this.atEnd() && !this.at(">")) {
      const start = this.pos;
      this.annotations();
      if (this.at("*")) {
        this.pos++;
        typeArguments.push(this.span(start));
      } else {
        if (this.at("in") || (this.at("out") && (this.peek(1).kind === "identifier" || this.isText(1, "(") || this.isText(1, "@")))) {
          this.pos++;
        }
        const type = this.type();
        typeArguments.push({ type, ...this.span(start) });
      }
      if (!this.at(",")) {
        break;
      }
      this.pos++;
    }
    this.close(">", open);
    return typeArguments;
  }

  // --- Statements ---

  /** Parses statements up to a "}" or the end. */
  private statements(): ast.Statement[] {
    const statements: ast.Statement[] = [];
    while (!this.atEnd() && !this.at("}")) {
      if (this.at(";")) {
        this.pos++;
        continue;
      }
      this.failed = false;
      const start = this.pos;
      statements.push(this.statement());
      this.endStatement();
      if (this.pos === start) {
        this.pos++;
      }
    }
    return statements;
  }

  private statement(): ast.Statement {
    const start = this.pos;
    if (this.startsNamedDeclaration()) {
      const declaration = this.declaration("local");
      if (declaration) {
        return declaration;
      }
    }
    const target = this.expression();
    if (ASSIGNMENTS.has(this.text()) && !this.isNewline()) {
      const operator = this.text();
      this.pos++;
      return { kind: "assignment", operator, target, value: this.expression(), ...this.span(start) };
    }
    return target;
  }

  /** Unlike startsDeclaration(), false at the values `object : A {}` and `fun(x: Int) = x`. */
  private startsNamedDeclaration(): boolean {
    return this.lookAhead(() => {
      this.skipModifiers();
      if (this.at("object")) {
        return !this.isText(1, ":") && !this.isText(1, "{");
      }
      if (!this.at("fun") || this.isText(1, "interface")) {
        return DECLARATION_KEYWORDS.has(this.text());
      }
      this.pos++;
      this.typeParameters();
      return this.at("(") || this.at("") ? this.callableHeader().name !== undefined : !this.isAnonymousWithReceiver();
    });
  }

  /** `fun Int.(x: Int) = ...`, after its "fun". */
  private isAnonymousWithReceiver(): boolean {
    return this.attempt(() => this.callableHeader(), (header) => header.receiver !== undefined && !header.name) !== undefined;
  }

  /** Reports and skips anything left on the line after a statement. */
  private endStatement(): void {
    if (this.atEnd() || this.at("}") || this.at(";") || this.peek().newlineBefore) {
      return;
    }
    this.unexpected();
    this.skipLine();
  }

  private block(): ast.Block {
    const start = this.pos;
    if (!this.at("{")) {
      this.expected("Expected '{'");
      return { kind: "block", statements: [], ...this.span(start) };
    }
    const statements = this.braces(() => this.statements());
    return { kind: "block", statements, ...this.span(start) };
  }

  /** The body of an `if`, loop or `when` branch: a block or a single statement. */
  private body(owner: string): ast.Statement | undefined {
    if (this.at("{")) {
      this.blockAt = this.pos;
    } else if (!this.startsExpression() && !this.startsDeclaration()) {
      this.expected(`Expected '{ }' or a statement after ${owner}`);
      return undefined;
    }
    return this.statement();
  }

  // --- Expressions ---

  private expression(level = 0): ast.Expression {
    if (level === PRECEDENCE.length) {
      return this.prefix();
    }
    const start = this.pos;
    let left = this.expression(level + 1);
    for (;;) {
      const operator = this.operatorAt(level);
      if (!operator) {
        return left;
      }
      this.pos += operator.length;
      const { text } = operator;
      if (text === "is" || text === "!is" || text === "as" || text === "as?") {
        const type = this.type(`Expected a type after '${text}'`);
        left = { kind: "typeCheck", operator: text, expression: left, type, ...this.span(start) };
      } else {
        const right = this.expression(level + 1);
        left = { kind: "binary", operator: text, left, right, ...this.span(start) };
      }
    }
  }

  /** The binary operator here, if it has this precedence and belongs to this line. */
  private operatorAt(level: number): Operator | undefined {
    const token = this.peek();
    if (token === this.eof || (this.isNewline() && !CONTINUES_LINE.has(token.text))) {
      return undefined;
    }
    const operators = PRECEDENCE[level];
    if (!operators) {
      return token.kind === "identifier" ? { text: token.text, length: 1 } : undefined;
    }
    let { text } = token;
    let length = 1;
    if (this.isAdjacent(1)) {
      const next = this.text(1);
      if ((text === ">" && next === "=") || (text === "as" && next === "?") || (text === "!" && (next === "in" || next === "is"))) {
        text += next;
        length = 2;
      }
    }
    return operators.has(text) ? { text, length } : undefined;
  }

  private prefix(): ast.Expression {
    const start = this.pos;
    const operator = this.text();
    if (["-", "+", "++", "--", "!", "!!"].includes(operator)) {
      this.pos++;
      return { kind: "unary", operator, isPrefix: true, operand: this.prefix(), ...this.span(start) };
    }
    if (this.at("@")) {
      this.annotations();
      return this.prefix();
    }
    if (this.atLabel()) {
      const label = this.takeName();
      this.pos++;
      if (this.at("{") && this.blockAt === start) {
        this.blockAt = this.pos;
      }
      return { kind: "labeled", label, expression: this.prefix(), ...this.span(start) };
    }
    return this.postfix();
  }

  /** `name@`, with nothing in between. */
  private atLabel(): boolean {
    return this.peek().kind === "identifier" && this.isText(1, "@") && this.isAdjacent(1);
  }

  private postfix(): ast.Expression {
    const start = this.pos;
    let expression = this.at("::") ? this.reference(start) : this.atom();
    for (;;) {
      const text = this.text();
      if (this.isNewline() && text !== "." && text !== "?.") {
        return expression;
      }
      if (text === "." || text === "?.") {
        this.pos++;
        const name = this.at("(") ? undefined : this.memberName(text);
        expression = { kind: "member", receiver: expression, isSafe: text === "?.", name, ...this.span(start) };
        if (this.at("(") && !name) {
          this.atom(); // `a.(f)()`, which calls an extension function held in a variable.
        }
      } else if (text === "!!" || text === "++" || text === "--") {
        this.pos++;
        expression = { kind: "unary", operator: text, isPrefix: false, operand: expression, ...this.span(start) };
      } else if (text === "[") {
        const indices = this.collection();
        if (indices.length === 0) {
          this.errorAt(this.pos - 1, "Expected an index or key between '[' and ']'");
        }
        expression = { kind: "index", receiver: expression, indices, ...this.span(start) };
      } else if (text === "::" || this.atNullableReference()) {
        while (!this.at("::") && !this.at(":")) {
          this.pos++;
        }
        expression = this.reference(start, expression);
      } else {
        const call = this.callSuffix(start, expression);
        if (!call) {
          return expression;
        }
        expression = call;
      }
    }
  }

  private memberName(operator: string): ast.Name | undefined {
    if (this.peek().newlineBefore && this.startsDeclaration()) {
      this.expected(`Expected a name after '${operator}'`);
      return undefined;
    }
    return this.name(`Expected a name after '${operator}'`);
  }

  /** `String?::length`. The lexer sees "?:" and ":" there. */
  private atNullableReference(): boolean {
    let ahead = 0;
    while (this.isText(ahead, "?")) {
      ahead++;
    }
    return (ahead > 0 && this.isText(ahead, "::")) || (this.isText(ahead, "?:") && this.isText(ahead + 1, ":") && this.isAdjacent(ahead + 1));
  }

  private reference(start: number, receiver?: ast.Expression): ast.CallableReference {
    this.pos++;
    let name: ast.Name | undefined;
    if (this.at("class")) {
      name = this.nameNode();
      this.pos++;
    } else {
      name = this.name("Expected a name or 'class' after '::'");
    }
    return { kind: "reference", receiver, name, ...this.span(start) };
  }

  /** Type arguments, "(...)" and trailing lambdas; undefined if there are none here. */
  private callSuffix(start: number, callee: ast.Expression): ast.CallExpression | undefined {
    const from = this.pos;
    let typeArguments: ast.TypeArgument[] = [];
    if (this.at("<")) {
      // Or it's a comparison.
      typeArguments = this.attempt(() => this.typeArguments(), () => this.canFollowTypeArguments()) ?? [];
    }
    const args: ast.Argument[] = [];
    if (this.at("(") && !(this.pos > from && this.peek().newlineBefore)) {
      args.push(...this.arguments());
    }
    while (!this.noTrailingLambda) {
      const lambda = this.trailingLambda(this.pos > from);
      if (!lambda) {
        break;
      }
      args.push({ value: lambda, start: lambda.start, end: lambda.end });
    }
    return this.pos > from ? { kind: "call", callee, typeArguments, arguments: args, ...this.span(start) } : undefined;
  }

  private canFollowTypeArguments(): boolean {
    const next = this.peek();
    if (next === this.eof || next.newlineBefore) {
      return true;
    }
    return next.kind === "operator" && !["+", "-", "!", "++", "--", "/", "%", "<=", "=", "*", "[", "@"].includes(next.text);
  }

  /** `{ }`, `label@ { }` or `@Annotation { }` after a call. */
  private trailingLambda(isCall: boolean): ast.Expression | undefined {
    if (this.at("{") && (isCall || !this.isNewline())) {
      return this.lambda();
    }
    if (this.isNewline() || !(this.at("@") || this.atLabel())) {
      return undefined;
    }
    return this.attempt(
      () => {
        while (this.at("@") || this.atLabel()) {
          if (this.at("@")) {
            this.annotations();
          } else {
            this.pos += 2;
          }
        }
        return this.at("{") ? this.lambda() : undefined;
      },
      (lambda) => lambda !== undefined,
      false,
      true,
    );
  }

  /** The values between "(" and ")". */
  private arguments(): ast.Argument[] {
    const args: ast.Argument[] = [];
    if (!this.at("(")) {
      this.expected("Expected '('");
      return args;
    }
    this.parentheses(() => {
      while (!this.atEnd() && !this.at(")")) {
        const start = this.pos;
        let name: ast.Name | undefined;
        if (this.peek().kind === "identifier" && this.isText(1, "=")) {
          name = this.takeName();
          this.pos++;
        }
        if (this.at("*")) {
          this.pos++; // Spreads an array.
        }
        const value = this.expression();
        args.push({ name, value, ...this.span(start) });
        if (!this.at(",")) {
          return;
        }
        this.pos++;
      }
    });
    return args;
  }

  private atom(): ast.Expression {
    const start = this.pos;
    const token = this.peek();
    switch (token.kind) {
      case "identifier":
        return { kind: "name", ...this.takeName() };
      case "number":
        this.pos++;
        return { kind: "literal", type: "number", ...this.span(start) };
      case "char":
        this.pos++;
        this.checkChar(token);
        return { kind: "literal", type: "char", ...this.span(start) };
      case "string":
        this.pos++;
        return { kind: "string", templates: this.stringTemplates(token), ...this.span(start) };
    }
    switch (token.text) {
      case "true":
      case "false":
        this.pos++;
        return { kind: "literal", type: "boolean", ...this.span(start) };
      case "null":
        this.pos++;
        return { kind: "literal", type: "null", ...this.span(start) };
      case "this":
      case "super":
        this.pos++;
        if (token.text === "super" && this.at("<")) {
          this.typeArguments();
        }
        return { kind: token.text, label: this.labelReference(), ...this.span(start) };
      case "(": {
        let expression!: ast.Expression;
        this.parentheses(() => {
          expression = this.expression();
        });
        return { kind: "parenthesized", expression, ...this.span(start) };
      }
      case "[":
        return { kind: "collection", elements: this.collection(), ...this.span(start) };
      case "{":
        return this.blockAt === start && !this.atLambdaParameters() ? this.block() : this.lambda();
      case "if":
        return this.ifExpression();
      case "when":
        return this.whenExpression();
      case "try":
        return this.tryExpression();
      case "for":
        return this.forLoop();
      case "while":
      case "do":
        return this.whileLoop();
      case "object": {
        this.pos++;
        const supertypes = this.supertypes();
        if (!this.at("{")) {
          this.expected("Expected '{' after 'object'");
        }
        const { bodyStart, members } = this.at("{") ? this.classBody(false) : { bodyStart: undefined, members: [] };
        return { kind: "object", annotations: [], modifiers: [], supertypes, bodyStart, members, ...this.span(start) };
      }
      case "fun":
        return this.functionDeclaration(start, { annotations: [], modifiers: [] }, false);
      case "return":
      case "throw":
      case "break":
      case "continue": {
        this.pos++;
        const label = token.text === "throw" ? undefined : this.labelReference();
        const hasValue = token.text === "throw" || (token.text === "return" && !this.isNewline() && this.startsExpression());
        return { kind: token.text, label, value: hasValue ? this.expression() : undefined, ...this.span(start) };
      }
    }
    this.expectedValue();
    return this.missing();
  }

  /** The `@label` in `return@label` and `this@Outer`. */
  private labelReference(): ast.Name | undefined {
    if (!this.at("@") || !this.isAdjacent(0) || this.peek(1).kind !== "identifier" || !this.isAdjacent(1)) {
      return undefined;
    }
    this.pos++;
    return this.takeName();
  }

  private checkChar({ text, start, end }: Token): void {
    if (text.length < 2 || !text.endsWith("'")) {
      this.error("This character is missing its closing quote", start, end);
    } else if (text === "''") {
      this.error("A character can't be empty", start, end);
    } else if (!/^'(?:\\(?:[tbrn'"\\$]|u[\da-fA-F]{4})|[^\\])'$/.test(text)) {
      this.error(
        text[1] === "\\" ? "This isn't a valid escape" : "Single quotes hold one character. Use double quotes for text.",
        start,
        end,
      );
    }
  }

  private stringTemplates(token: Token): ast.Expression[] {
    const { closed, templates, badEscapes } = readString(this.source, token.start);
    for (const start of badEscapes) {
      this.error("This isn't a valid escape. Use '\\\\' for a backslash.", start, Math.min(start + 2, token.end));
    }
    const unclosed = templates.find((t) => !t.closed);
    if (unclosed) {
      this.error("This '${' is never closed. Add '}' after the value.", unclosed.start, unclosed.codeStart);
    } else if (!closed) {
      this.error("This text is missing its closing quote", token.start, token.text.includes("\n") ? token.start + 3 : token.end);
    }
    return templates
      .filter((t) => t.closed)
      .map(({ codeStart, codeEnd }) => {
        const tokens = tokenize(this.source.slice(codeStart, codeEnd)).map((t) => ({
          ...t,
          start: t.start + codeStart,
          end: t.end + codeStart,
        }));
        return new Parser(this.source, tokens, codeEnd, this.errors).parseTemplate();
      });
  }

  /** The elements between "[" and "]". */
  private collection(): ast.Expression[] {
    const open = this.pos;
    const elements: ast.Expression[] = [];
    this.nested(false, () => {
      this.pos++;
      while (!this.atEnd() && !this.at("]")) {
        elements.push(this.expression());
        if (!this.at(",")) {
          break;
        }
        this.pos++;
      }
      this.close("]", open);
    });
    return elements;
  }

  private lambda(): ast.LambdaExpression {
    const start = this.pos;
    let parameters: ast.Variable[] | undefined;
    const statements = this.braces(() => {
      parameters = this.lambdaParameters();
      return this.statements();
    });
    return { kind: "lambda", parameters, statements, ...this.span(start) };
  }

  /** At a "{" that has parameters and "->" after it. */
  private atLambdaParameters(): boolean {
    const resume = this.pos++;
    const found = this.lambdaParameters() !== undefined;
    this.pos = resume;
    return found;
  }

  private lambdaParameters(): ast.Variable[] | undefined {
    if (this.at("->")) {
      this.pos++;
      return [];
    }
    const looksRight = this.lookAhead(() => {
      this.skipModifiers();
      if (!this.at("(") && this.peek().kind !== "identifier") {
        return false;
      }
      this.skipOne();
      return this.at("->") || this.at(",") || this.at(":");
    });
    if (!looksRight) {
      return undefined;
    }
    return this.attempt(() => {
      const parameters: ast.Variable[] = [];
      do {
        if (parameters.length > 0) {
          this.pos++;
          if (this.at("->")) {
            break;
          }
        }
        const start = this.pos;
        this.modifiers();
        const variable = this.at("(") ? this.destructuring() : { name: this.name("") };
        parameters.push({ ...variable, type: this.optionalType(), ...this.span(start) });
      } while (this.at(","));
      if (!this.at("->")) {
        this.expected("");
      }
      this.pos++;
      return parameters;
    });
  }

  private condition(keyword: string): ast.Expression {
    if (!this.at("(")) {
      this.expected(`Expected '(' and a condition after '${keyword}'`);
      return this.missing();
    }
    let expression!: ast.Expression;
    this.parentheses(() => {
      expression = this.expression();
      if (this.at("=")) {
        this.errorAt(this.pos, "'=' stores a value. Use '==' to compare.");
        this.pos++;
        this.expression();
      }
    });
    return expression;
  }

  private ifExpression(): ast.Expression {
    const start = this.pos++;
    const condition = this.condition("if");
    let thenBranch: ast.Statement | undefined;
    if (!this.at("else") && !this.at(";")) {
      thenBranch = this.body("'if (...)'");
    }
    if (this.at(";") && this.isText(1, "else")) {
      this.pos++;
    }
    let elseBranch: ast.Statement | undefined;
    // `else ->` is the next branch of a surrounding `when`.
    if (this.at("else") && !this.isText(1, "->")) {
      this.pos++;
      if (!this.at(";")) {
        elseBranch = this.body("'else'");
      }
    }
    return { kind: "if", condition, thenBranch, elseBranch, ...this.span(start) };
  }

  private whenExpression(): ast.Expression {
    const start = this.pos++;
    let subject: ast.Statement | undefined;
    if (this.at("(")) {
      this.parentheses(() => {
        subject = this.startsDeclaration() ? this.statement() : this.expression();
      });
    }
    const entries: ast.WhenEntry[] = [];
    if (this.at("{")) {
      this.braces(() => {
        while (!this.atEnd() && !this.at("}")) {
          if (this.at(";")) {
            this.pos++;
            continue;
          }
          this.failed = false;
          const entryStart = this.pos;
          entries.push(this.whenEntry());
          if (this.failed) {
            this.skipLine();
          }
          if (this.pos === entryStart) {
            this.pos++;
          }
        }
      });
    } else {
      this.expected("Expected '{' and the branches of 'when'");
    }
    return { kind: "when", subject, entries, ...this.span(start) };
  }

  private whenEntry(): ast.WhenEntry {
    const start = this.pos;
    const conditions: ast.WhenCondition[] = [];
    const isElse = this.at("else");
    if (isElse) {
      this.pos++;
    } else {
      while (!this.at("->") && !this.atEnd()) {
        conditions.push(this.whenCondition());
        if (!this.at(",")) {
          break;
        }
        this.pos++;
      }
    }
    let guard: ast.Expression | undefined;
    if (this.at("if")) {
      this.pos++;
      guard = this.expression();
    }
    let body: ast.Statement | undefined;
    if (this.at("->")) {
      this.pos++;
      body = this.body("'->'");
    } else {
      this.expected("Expected '->' and what to do in this case");
    }
    return { isElse, conditions, guard, body, ...this.span(start) };
  }

  private whenCondition(): ast.WhenCondition {
    const isNegated = this.at("!") && this.isAdjacent(1) && (this.isText(1, "in") || this.isText(1, "is"));
    if (isNegated) {
      this.pos++;
    }
    if (this.at("in")) {
      this.pos++;
      return { kind: isNegated ? "!in" : "in", expression: this.expression() };
    }
    if (this.at("is")) {
      this.pos++;
      return { kind: isNegated ? "!is" : "is", type: this.type("Expected a type after 'is'") };
    }
    return { kind: "expression", expression: this.expression() };
  }

  private tryExpression(): ast.Expression {
    const start = this.pos++;
    const body = this.block();
    const catches: { parameter?: ast.Parameter; body: ast.Block }[] = [];
    while (this.at("catch") && this.isText(1, "(")) {
      this.pos++;
      const [parameter] = this.parameters({ typeRequired: true });
      catches.push({ parameter, body: this.block() });
    }
    let finallyBody: ast.Block | undefined;
    if (this.at("finally") && this.isText(1, "{")) {
      this.pos++;
      finallyBody = this.block();
    }
    if (catches.length === 0 && !finallyBody) {
      this.errorAt(start, "'try' needs a 'catch' or 'finally' after it");
    }
    return { kind: "try", body, catches, finallyBody, ...this.span(start) };
  }

  private forLoop(): ast.Expression {
    const start = this.pos++;
    let variable: ast.Variable = this.span(start);
    let iterable: ast.Expression = this.missing();
    if (this.at("(")) {
      this.parentheses(() => {
        this.modifiers();
        if (this.at("val") || this.at("var")) {
          this.pos++;
        }
        const variableStart = this.pos;
        const declared = this.at("(") ? this.destructuring() : { name: this.name("Expected a variable name, like 'i in 1..10'") };
        variable = { ...declared, type: this.optionalType(), ...this.span(variableStart) };
        if (this.at("in")) {
          this.pos++;
          iterable = this.expression();
        } else {
          this.expected("Expected 'in' and what to loop over");
        }
      });
    } else {
      this.expected("Expected '(' after 'for', like 'for (i in 1..10)'");
    }
    return { kind: "for", variable, iterable, body: this.loopBody("'for (...)'"), ...this.span(start) };
  }

  private whileLoop(): ast.Expression {
    const start = this.pos;
    if (this.at("while")) {
      this.pos++;
      const condition = this.condition("while");
      return { kind: "while", condition, body: this.loopBody("'while (...)'"), ...this.span(start) };
    }
    this.pos++;
    const body = this.at("while") ? undefined : this.loopBody("'do'");
    if (this.at(";")) {
      this.pos++;
    }
    if (!this.at("while")) {
      this.expected("Expected 'while (...)' after the 'do' block");
      return { kind: "doWhile", condition: this.missing(), body, ...this.span(start) };
    }
    this.pos++;
    return { kind: "doWhile", condition: this.condition("while"), body, ...this.span(start) };
  }

  private loopBody(owner: string): ast.Statement | undefined {
    return this.at(";") ? undefined : this.body(owner);
  }

  // --- Brackets ---

  /** Runs `parse` with the settings that apply between a pair of brackets. */
  private nested<T>(newlinesMatter: boolean, parse: () => T): T {
    const outer = { newlinesMatter: this.newlinesMatter, noTrailingLambda: this.noTrailingLambda };
    this.newlinesMatter = newlinesMatter;
    this.noTrailingLambda = false;
    const result = parse();
    this.newlinesMatter = outer.newlinesMatter;
    this.noTrailingLambda = outer.noTrailingLambda;
    return result;
  }

  private parentheses(parse: () => void): void {
    const open = this.pos;
    if (!this.at("(")) {
      this.expected("Expected '('");
      return;
    }
    this.nested(false, () => {
      this.pos++;
      parse();
      this.close(")", open);
    });
  }

  private braces<T>(parse: () => T): T {
    return this.nested(true, () => {
      this.pos++;
      // Statements inside clear this as they go, but one outside may have failed already.
      const failedBefore = this.failed;
      const result = parse();
      this.failed = failedBefore;
      if (this.at("}")) {
        this.pos++;
      } else if (!this.reportedBrace) {
        this.reportedBrace = true;
        this.failed = false;
        this.errorAt(this.unclosedBrace(), "This '{' is never closed. Add a '}' where it ends.");
      }
      return result;
    });
  }

  /**
   * Which "{" is missing its "}". Taking the braces at face value would
   * blame the outermost one, as every later "}" closes the wrong thing.
   * Indentation gives the real culprit away.
   */
  private unclosedBrace(): number {
    const open: number[] = [];
    for (let i = 0; i < this.tokens.length; i++) {
      const { text, newlineBefore } = this.tokens[i];
      if (text === "{") {
        open.push(i);
      } else if (text === "}") {
        const opener = open.pop();
        if (opener !== undefined && newlineBefore && this.indentation(i) < this.indentation(opener)) {
          return opener;
        }
      }
    }
    return open.pop() ?? 0;
  }

  private indentation(index: number): number {
    const { start } = this.tokens[index];
    const lineStart = Math.max(this.source.lastIndexOf("\n", start - 1), this.source.lastIndexOf("\r", start - 1)) + 1;
    return this.source.slice(lineStart).search(/\S/);
  }

  /** Expects the bracket closing the one at `open`, and if it isn't here, looks for it nearby. */
  private close(closer: string, open: number): void {
    if (this.at(closer)) {
      this.pos++;
      return;
    }
    const opener = this.tokens[open].text;
    this.expected(
      this.atEnd() || this.peek().newlineBefore || this.at("{") || this.at("}")
        ? `Missing '${closer}' to close the '${opener}'`
        : `Expected ',' or '${closer}' here`,
    );
    const resume = this.pos;
    while (!this.atEnd() && !this.at("}") && !this.at(";") && !(this.peek().newlineBefore && this.startsStatementKeyword())) {
      if (this.at(closer)) {
        this.pos++;
        return;
      }
      this.skipOne();
    }
    this.pos = resume;
  }

  private startsStatementKeyword(): boolean {
    return (this.peek().kind === "keyword" && STATEMENT_KEYWORDS.has(this.text())) || this.startsDeclaration();
  }

  // --- Recovery ---

  /** Skips to the end of the line or statement, stepping over bracketed groups. */
  private skipLine(): void {
    while (!this.atEnd() && !this.at("}") && !this.at(";")) {
      this.skipOne();
      if (this.peek().newlineBefore) {
        return;
      }
    }
  }

  private skipOne(): void {
    if (CLOSERS.has(this.text())) {
      this.skipGroup();
    } else {
      this.pos++;
    }
  }

  /** Skips the bracketed group we are at, stopping early at a "}" that closes something outside it. */
  private skipGroup(): void {
    const closers: string[] = [];
    while (!this.atEnd()) {
      const text = this.text();
      const closer = CLOSERS.get(text);
      if (closer) {
        closers.push(closer);
      } else if (text === ")" || text === "]" || text === "}") {
        const match = closers.lastIndexOf(text);
        if (text === "}" && match === -1) {
          return;
        }
        if (match !== -1) {
          closers.length = match;
        }
      }
      this.pos++;
      if (closers.length === 0) {
        return;
      }
    }
  }

  /** Runs `look`, then goes back to where we were, forgetting any errors. */
  private lookAhead(look: () => boolean): boolean {
    return this.attempt(look, () => true, true) ?? false;
  }

  /**
   * Tries to parse something that may not be what's here. If that takes an
   * error, or `accept` turns the result down, it's as if it never happened.
   */
  private attempt<T>(
    parse: () => T,
    accept: (result: T) => boolean = () => true,
    alwaysRewind = false,
    keepErrors = false,
  ): T | undefined {
    const { pos, failed, newlinesMatter, noTrailingLambda, blockAt, reportedBrace } = this;
    const errorCount = this.errors.length;
    this.failed = false;
    const result = parse();
    const isAccepted = (keepErrors || (this.errors.length === errorCount && !this.failed)) && accept(result);
    if (isAccepted && !alwaysRewind) {
      this.failed ||= failed;
      return result;
    }
    this.errors.length = errorCount;
    Object.assign(this, { pos, failed, newlinesMatter, noTrailingLambda, blockAt, reportedBrace });
    return isAccepted ? result : undefined;
  }

  // --- Errors ---

  private error(message: string, start: number, end: number): void {
    if (!this.failed) {
      this.failed = true;
      this.errors.push({ message, start, end });
    }
  }

  private errorAt(index: number, message: string): void {
    const { start, end } = this.tokens[index];
    this.error(message, start, end);
  }

  /** Reports that something is missing before the current token. */
  private expected(message: string): void {
    const next = this.peek();
    const previous = this.tokens[this.pos - 1];
    if (previous && (next === this.eof || next.newlineBefore || next.text === "}" || next.text === ")")) {
      // The gap is at the end of what came before, not wherever the code resumes.
      this.error(message, previous.text.includes("\n") ? previous.end - 1 : previous.start, previous.end);
    } else {
      this.error(message, next.start, next.end);
    }
  }

  private expectedValue(): void {
    const previous = this.tokens[this.pos - 1];
    if (previous?.kind === "operator" && !["{", "}", ";", ")", "]"].includes(previous.text)) {
      this.expected(`Expected a value after '${previous.text}'`);
    } else if (this.atEnd() || previous?.text === "(") {
      this.expected("Expected a value here");
    } else {
      this.unexpected(); // Nothing was left waiting for a value.
    }
  }

  private unexpected(): void {
    const { kind, text } = this.peek();
    if (kind === "operator" && text === ")") {
      this.errorAt(this.pos, "This ')' has no matching '('");
    } else if (text === "else") {
      this.errorAt(this.pos, "This 'else' has no matching 'if'");
    } else {
      this.errorAt(this.pos, kind === "string" ? "Didn't expect text here" : `Didn't expect '${text}' here`);
    }
  }

  // --- Tokens ---

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.eof;
  }

  private text(offset = 0): string {
    return this.peek(offset).text;
  }

  private at(text: string): boolean {
    return this.text() === text;
  }

  private isText(offset: number, text: string): boolean {
    return this.text(offset) === text;
  }

  private atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  /** Whether a line break before the current token would end the statement. */
  private isNewline(): boolean {
    return this.newlinesMatter && this.peek().newlineBefore;
  }

  /** Whether the token touches the one before it. */
  private isAdjacent(offset: number): boolean {
    return this.peek(offset).start === this.tokens[this.pos + offset - 1]?.end;
  }

  private startsExpression(): boolean {
    const { kind, text } = this.peek();
    if (this.atEnd()) {
      return false;
    }
    return kind === "keyword" ? EXPRESSION_KEYWORDS.has(text) : kind === "operator" ? EXPRESSION_OPERATORS.has(text) : true;
  }

  private name(message: string): ast.Name | undefined {
    if (this.peek().kind === "identifier") {
      return this.takeName();
    }
    this.missingName(message);
    return undefined;
  }

  private missingName(message: string): void {
    const { kind, text, newlineBefore } = this.peek();
    if (kind === "keyword" && !newlineBefore) {
      this.errorAt(this.pos, `'${text}' is a Kotlin keyword, so it can't be used as a name`);
    } else {
      this.expected(message);
    }
  }

  private takeName(): ast.Name {
    const name = this.nameNode();
    this.pos++;
    return name;
  }

  private nameNode(): ast.Name {
    const { text, start, end } = this.peek();
    return { text, start, end };
  }

  private missing(): ast.ErrorNode {
    const { end } = this.tokens[this.pos - 1] ?? this.eof;
    return { kind: "error", start: end, end };
  }

  /** The source range of the tokens from `start` up to the current one. */
  private span(start: number, end = this.pos): ast.Node {
    const from = this.tokens[start]?.start ?? this.eof.start;
    return { start: from, end: end > start ? this.tokens[end - 1].end : from };
  }
}
