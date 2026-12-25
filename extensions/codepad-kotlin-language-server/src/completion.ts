import type * as ast from "./ast";
import { readString, tokenize, type Token } from "./lexer";
import { localsInScope, type Local, type LocalKind } from "./locals";
import { parseKotlin, type ParseOptions } from "./parser";

export type CompletionKind = LocalKind | "interface" | "object" | "enum" | "enumEntry" | "typealias" | "typeParameter" | "keyword" | "block" | "word";

export interface Completion {
  readonly label: string;
  readonly kind: CompletionKind;
  /** The part of the signature after the name, e.g. ": Int". */
  readonly detail?: string;
  /** What to insert, if not the label. */
  readonly insertText?: string;
  /** `insertText` is in snippet syntax, with $1 where the cursor goes. */
  readonly isSnippet?: boolean;
}

/** A code template from Codepad's language rules, in snippet syntax. */
export interface CodeBlock {
  readonly id: string;
  readonly label: string;
  readonly template: string;
}

export interface CompletionOptions extends ParseOptions {
  readonly blocks?: readonly CodeBlock[];
  /** Names to offer after everything else, such as those in other open files. */
  readonly words?: Iterable<string>;
}

/**
 * What could be typed at an offset, most useful first. Not filtered by what
 * has been typed of it so far. Empty where there's nothing to go by, such as
 * after a "." on something whose type isn't known.
 */
export function completionsAt(source: string, offset: number, options: CompletionOptions = {}): Completion[] {
  let start = offset;
  while (start > 0 && IDENTIFIER_PART.test(source[start - 1])) {
    start--;
  }
  if (/\p{Nd}/u.test(source.charAt(start)) && start < offset) {
    return []; // A number.
  }
  let end = offset;
  while (end < source.length && IDENTIFIER_PART.test(source[end])) {
    end++;
  }
  // Parsing with a name of our own in place of the word shows what the word
  // is, whether or not it has been started or happens to spell a keyword.
  const marked = source.slice(0, start) + MARKER + source.slice(end);
  const tokens = codeAround(marked, start);
  if (!tokens) {
    return [];
  }
  const words = new Set([...namesIn(marked), ...(options.words ?? [])]);
  const found = new Completer(marked, start, tokens, { ...options, words }).run();
  const labels = new Set<string>([MARKER]);
  return found.filter(({ label }) => !labels.has(label) && labels.add(label));
}

/** Every name used in a file, for `CompletionOptions.words`. */
export function namesIn(source: string): Set<string> {
  return new Set(
    tokenize(source)
      .filter((t) => t.kind === "identifier" && t.text.length > 2)
      .map((t) => t.text),
  );
}

const IDENTIFIER_PART = /[\p{L}\p{Nl}\p{Nd}_]/u;
const MARKER = "codepadCursor_";

/** These are followed by something else on the line, so they come with a space. */
const spaced = (...words: string[]) => words.map((word) => keyword(word, `${word} `));

function keyword(label: string, insertText?: string): Completion {
  return { label, kind: "keyword", insertText };
}

const MODIFIERS = new Set([
  "private", "public", "internal", "protected", "open", "abstract", "final", "override", "suspend", "const", "lateinit",
  "inline", "operator", "infix", "tailrec", "external", "data", "sealed", "enum", "annotation", "value", "inner", "companion",
  "expect", "actual",
]);
const DECLARATIONS = spaced("val", "var", "fun", "class", "interface", "object");
const TYPE_DECLARATIONS = spaced("data class", "enum class", "sealed class", "sealed interface");
const FILE_KEYWORDS = [...DECLARATIONS, ...TYPE_DECLARATIONS, ...spaced("private", "internal", "suspend", "const", "abstract", "open", "typealias", "import", "package", "public", "inline", "operator", "infix", "annotation class")];
const MEMBER_KEYWORDS = [
  ...DECLARATIONS,
  ...spaced("override", "private", "protected", "internal"),
  keyword("init", "init {\n    $0\n}"),
  keyword("companion object", "companion object {\n    $0\n}"),
  keyword("constructor", "constructor($1) {\n    $0\n}"),
  ...spaced("suspend", "lateinit", "abstract", "open", "inner class", "public", "inline", "operator", "infix"),
  ...TYPE_DECLARATIONS,
].map((k) => ({ ...k, isSnippet: k.insertText?.includes("$") }));
const STATEMENT_KEYWORDS = spaced("val", "var", "if", "for", "while", "when", "try", "fun", "class", "throw");
const VALUE_KEYWORDS = [keyword("true"), keyword("false"), keyword("null"), ...spaced("if", "when", "try", "object", "throw")];
const INFIX_KEYWORDS = spaced("in", "is", "as", "to", "until", "downTo", "step");

/** Blocks that make sense as a value, as in `val x = if ... else ...`. */
const VALUE_BLOCKS = new Set(["if-else", "when", "try-catch"]);
const DECLARATION_BLOCKS = new Set(["fun", "class"]);

/** The names a Kotlin file uses most without importing. The full standard library is yet to come. */
const COMMON_TYPES = [
  "String", "Int", "Boolean", "Double", "Long", "Float", "Char", "Byte", "Short", "Any", "Unit", "Nothing", "List",
  "MutableList", "Map", "MutableMap", "Set", "MutableSet", "Array", "Pair",
].map((label): Completion => ({ label, kind: "class" }));
const COMMON_FUNCTIONS: Completion[] = [
  ["println", "(message: Any?)"], ["print", "(message: Any?)"], ["readln", "()"], ["listOf", "(vararg elements: T)"],
  ["mutableListOf", "(vararg elements: T)"], ["mapOf", "(vararg pairs: Pair<K, V>)"],
  ["mutableMapOf", "(vararg pairs: Pair<K, V>)"], ["setOf", "(vararg elements: T)"],
  ["mutableSetOf", "(vararg elements: T)"], ["arrayOf", "(vararg elements: T)"], ["require", "(value: Boolean)"],
  ["check", "(value: Boolean)"], ["error", "(message: Any)"], ["maxOf", "(a: T, b: T)"], ["minOf", "(a: T, b: T)"],
].map(([label, detail]) => functionCompletion(label, detail));
COMMON_FUNCTIONS.push({ label: "repeat", kind: "function", detail: "(times: Int) { }", insertText: "repeat($1) {\n    $0\n}", isSnippet: true });

type TreeObject = Readonly<Record<string, unknown>>;
type Container = ast.ClassDeclaration | ast.ObjectDeclaration;

/** Steps from the file down to the marker, each with the field it was found in. */
type Path = readonly { readonly node: TreeObject; readonly key: string }[];

class Completer {
  private readonly file: ast.KotlinFile;
  private readonly path: Path;
  private foundReceiverTypes: Set<string | undefined> | undefined;
  private foundLocals: Local[] | undefined;
  /** Index of the marker in `tokens`. */
  private readonly index: number;

  constructor(
    private readonly source: string,
    private readonly start: number,
    /** Of the code the marker is directly in: the file, or one string template. */
    private readonly tokens: readonly Token[],
    private readonly options: CompletionOptions,
  ) {
    this.file = parseKotlin(source, options).file;
    this.path = findMarker(this.file as unknown as TreeObject, start) ?? [];
    this.index = tokens.findIndex((t) => t.start === start);
  }

  run(): Completion[] {
    if (this.isAfterLoopVariable()) {
      return spaced("in");
    }
    if (this.path.length === 0) {
      return this.outsideTree();
    }
    const { node, key } = this.path[this.path.length - 1];
    const parent = this.path[this.path.length - 2];
    if (node.kind === "binary") {
      return this.afterValue();
    }
    if (node.kind === "name") {
      return this.value();
    }
    if (parent.node.kind === "member") {
      return this.members(parent.node.receiver as ast.Expression);
    }
    if (parent.node.kind === "reference") {
      const receiver = parent.node.receiver as ast.Expression | undefined;
      const names = receiver ? this.members(receiver) : this.visible().filter((c) => c.kind === "function" || c.kind === "property" || c.kind === "class");
      return [...names, ...(receiver ? [keyword("class")] : [])].map(withoutCall);
    }
    // One part of a dotted type: `String`, or `Entry` in `Map.Entry`.
    const type = this.path[this.path.length - 3]?.node;
    if (key === "name" && type?.kind === "userType") {
      const [first] = (type as unknown as ast.UserType).parts;
      return first.name.start === this.start ? this.types() : this.nestedTypes(first.name.text);
    }
    if (parent.node.path !== undefined && parent.node.target === undefined && !("isWildcard" in parent.node)) {
      return parent.node.arguments ? this.types() : [];
    }
    if (key === "name" && parent.key === "parameters" && this.path[this.path.length - 3].node.kind === "class") {
      return this.constructorKeywords();
    }
    return []; // Something being named, which is up to whoever is typing.
  }

  /** `class A(|)`, `class A(private |)`. */
  private constructorKeywords(): Completion[] {
    return MODIFIERS.has(this.text(-1)) ? spaced("val", "var") : ["(", ","].includes(this.text(-1)) ? spaced("val", "var", "private val", "private var") : [];
  }

  /** The parser made nothing of the marker, so it's where a keyword goes, or a mistake. */
  private outsideTree(): Completion[] {
    const container = this.enclosing((n) => n.kind === "class" || n.kind === "object" || n.kind === "function");
    const isInside = container && this.isInBody(container);
    if (this.text(-1) === "" || !isInside || container.kind !== "function") {
      const previous = this.text(-1);
      const keywords = isInside ? MEMBER_KEYWORDS : FILE_KEYWORDS;
      if (this.isLineStart() || ["{", "}", ";"].includes(previous)) {
        return [...this.blocks(DECLARATION_BLOCKS), ...keywords];
      }
      return MODIFIERS.has(previous) ? keywords.filter((k) => k.label !== previous) : [];
    }
    return [];
  }

  /** `for (x |` or `for ((a, b) |`. */
  private isAfterLoopVariable(): boolean {
    const variable = this.index - 1;
    const open = this.text(-1) === ")" ? this.beforeGroup(variable) : variable - 1;
    return this.tokens[open]?.text === "(" && this.tokens[open - 1]?.text === "for" && this.tokens[variable].text !== "(";
  }

  /** After a finished value on the same line: `x |`, `} |`. */
  private afterValue(): Completion[] {
    const previous = this.text(-1);
    if (MODIFIERS.has(previous)) {
      return [...DECLARATIONS, ...TYPE_DECLARATIONS];
    }
    const continuations = this.continuations();
    return previous === "}" ? continuations : [...continuations, ...INFIX_KEYWORDS];
  }

  /** `else`, `catch` and `finally`, where one could come next. */
  private continuations(): Completion[] {
    if (this.text(-1) !== "}") {
      // `if (a) b |`
      let i = this.index - 1;
      while (i > 0 && !this.tokens[i].newlineBefore && this.tokens[i].text !== "else") {
        if (this.tokens[i].text === "if") {
          return spaced("else");
        }
        i--;
      }
      return this.tokens[i]?.text === "if" ? spaced("else") : [];
    }
    let owner = this.beforeGroup(this.index - 1);
    if (this.tokens[owner]?.text === ")") {
      owner = this.beforeGroup(owner);
    }
    switch (this.tokens[owner]?.text) {
      case "if":
        return spaced("else");
      case "try":
      case "catch":
        return [
          { label: "catch", kind: "keyword", insertText: "catch (${1:e}: ${2:Exception}) {\n    $0\n}", isSnippet: true },
          { label: "finally", kind: "keyword", insertText: "finally {\n    $0\n}", isSnippet: true },
        ];
      default:
        return [];
    }
  }

  /** Index of the token before the bracketed group that ends at `close`. */
  private beforeGroup(close: number): number {
    let depth = 0;
    for (let i = close; i >= 0; i--) {
      const { text } = this.tokens[i];
      if (text === ")" || text === "}" || text === "]") {
        depth++;
      } else if ((text === "(" || text === "{" || text === "[") && --depth === 0) {
        return i - 1;
      }
    }
    return -1;
  }

  // --- Values ---

  private value(): Completion[] {
    const words = [...(this.options.words ?? [])].map((label): Completion => ({ label, kind: "word" }));
    const names = [...this.visible(), ...COMMON_FUNCTIONS, ...COMMON_TYPES];
    if (this.isShortTemplate()) {
      // `$name` takes nothing but a name.
      return names.filter((c) => c.kind === "variable" || c.kind === "parameter" || c.kind === "property");
    }
    const visible = this.text(1) === "(" || this.text(1) === "{" ? names.map(withoutCall) : names;
    return [...this.argumentNames(), ...visible, ...this.valueKeywords(), ...words];
  }

  private valueKeywords(): Completion[] {
    const keywords = [...VALUE_KEYWORDS];
    if (this.enclosing((n) => n.kind === "class" || n.kind === "object" || n.receiver !== undefined && (n.kind === "function" || n.kind === "property"))) {
      keywords.unshift(keyword("this"));
    }
    if (this.isWhenCondition()) {
      keywords.unshift(keyword("else", "else -> "), ...spaced("is", "in"));
    }
    if (!this.isStatement()) {
      return this.withBlocks(keywords, VALUE_BLOCKS);
    }
    const loop = this.enclosing((n) => n.kind === "for" || n.kind === "while" || n.kind === "doWhile" || n.kind === "function" || n.kind === "lambda");
    const jumps = loop && loop.kind !== "function" && loop.kind !== "lambda" ? [keyword("break"), keyword("continue")] : [];
    const isInFunction = this.enclosing((n) => n.kind === "function") !== undefined;
    const isTopLevel = !this.path.some(({ node }) => node.kind === "block" || node.kind === "lambda");
    return this.withBlocks([
      ...this.continuations(),
      ...STATEMENT_KEYWORDS,
      ...(isTopLevel ? FILE_KEYWORDS : []),
      ...(isInFunction ? [keyword("return")] : []),
      ...jumps,
      ...keywords,
    ]);
  }

  /** Puts blocks in place of the keywords they begin with. */
  private withBlocks(keywords: readonly Completion[], ids?: ReadonlySet<string>): Completion[] {
    const blocks = this.blocks(ids);
    const firstWords = new Set(blocks.map((b) => b.label.split(" ")[0]));
    return [...blocks, ...keywords.filter((k) => !firstWords.has(k.label))];
  }

  private blocks(ids?: ReadonlySet<string>): Completion[] {
    return (this.options.blocks ?? [])
      .filter(({ id }) => !ids || ids.has(id))
      .map(({ label, template }) => ({ label, kind: "block", insertText: template, isSnippet: true }));
  }

  /** `name = ` for each parameter of a function or class in this file, inside a call to it. */
  private argumentNames(): Completion[] {
    const at = this.path.findLastIndex(({ node }) => node.kind === "call");
    // The call, then one of its arguments, then the marker as that argument's whole value.
    const isDirect = this.path.length === at + 3 && this.path[at + 1].node.name === undefined;
    const call = this.path[at]?.node as unknown as ast.CallExpression | undefined;
    if (!call || !isDirect || call.callee.kind !== "name" || this.path[at + 1].key !== "arguments") {
      return [];
    }
    const { text } = call.callee;
    const used = new Set(call.arguments.map((a) => a.name?.text));
    const parameters = this.declarationsInScope().flatMap((d) =>
      (d.kind === "function" || d.kind === "class") && d.name?.text === text ? (d.parameters ?? []) : [],
    );
    return parameters
      .filter((p) => p.name && !used.has(p.name.text))
      .map((p) => ({ label: `${p.name!.text} =`, kind: "parameter", insertText: `${p.name!.text} = ` }));
  }

  private locals(): Local[] {
    return (this.foundLocals ??= localsInScope(this.source, this.start));
  }

  /** Names of this file usable here on their own, nearest first. */
  private visible(): Completion[] {
    const locals = this.locals().map(({ name, kind, detail }) =>
      kind === "function" ? functionCompletion(name, detail) : { label: name, kind, detail },
    );
    return [...locals, ...this.declarationsInScope().flatMap((d) => this.describe(d))];
  }

  /** Members of the classes around the marker, innermost first, then the file's own declarations. */
  private declarationsInScope(): ast.Statement[] {
    const found: ast.Statement[] = [];
    let hasInstance = true;
    for (const container of this.path.length > 0 ? this.containersAround() : []) {
      const members = this.membersOf(container);
      found.push(...(hasInstance ? members : members.filter(isStatic)), ...companionMembers(container));
      // A nested class has no outer instance to take members from.
      const isNested = container.kind === "class" ? !container.modifiers.includes("inner") : container.name !== undefined;
      hasInstance &&= !isNested;
    }
    for (const { node } of this.path) {
      found.push(...this.receiverMembers(node));
    }
    return [...found, ...this.file.statements];
  }

  /** What an extension of one of this file's own classes can use on its own. */
  private receiverMembers({ kind, receiver }: TreeObject): ast.Statement[] {
    const name = kind === "function" || kind === "property" ? typeName(receiver as ast.TypeNode | undefined) : undefined;
    const target = name && this.file.statements.find((s) => nameOf(s) === name);
    return target ? this.membersOf(target as Container).filter((m) => !isStatic(m)) : [];
  }

  private containersAround(): Container[] {
    return this.path
      .map(({ node }) => node)
      .filter((n) => (n.kind === "class" || n.kind === "object") && this.isInBody(n))
      .reverse() as unknown as Container[];
  }

  /** A class's members, with the constructor's properties and enum entries as if declared in the body. */
  private membersOf(container: Container): ast.Statement[] {
    const properties = container.kind === "class" ? (container.parameters ?? []).filter((p) => p.isProperty) : [];
    return [
      ...properties.map(
        (p): ast.PropertyDeclaration => ({
          ...p,
          kind: "property",
          isMutable: false,
          typeParameters: [],
          variable: { name: p.name, type: p.type, start: p.start, end: p.end },
          accessors: [],
        }),
      ),
      ...container.members,
    ];
  }

  // --- After a dot ---

  private members(receiver: ast.Expression): Completion[] {
    if (receiver.kind === "this" && !receiver.label) {
      const extension = this.enclosing((n) => n.receiver !== undefined && (n.kind === "function" || n.kind === "property"));
      const [container] = this.containersAround();
      const isInExtension = extension && !(container && contains(extension, container.start));
      const members = isInExtension ? this.receiverMembers(extension) : container ? this.membersOf(container).filter((m) => !isStatic(m)) : [];
      return members.flatMap((m) => this.describe(m));
    }
    const name = receiver.kind === "name" ? receiver.text : undefined;
    if (name === undefined || this.locals().some((l) => l.name === name)) {
      return []; // Needs its type.
    }
    const target = this.container(name);
    if (!target) {
      return [];
    }
    if (target.kind === "object") {
      return target.members.flatMap((m) => this.describe(m));
    }
    const entries = target.entries.map((e): Completion => ({ label: e.name.text, kind: "enumEntry" }));
    const forEnums: Completion[] = target.modifiers.includes("enum")
      ? [{ label: "entries", kind: "property" }, functionCompletion("valueOf", "(value: String)")]
      : [];
    return [...entries, ...companionMembers(target).flatMap((m) => this.describe(m)), ...target.members.filter(isStatic).flatMap((m) => this.describe(m)), ...forEnums];
  }

  private container(name: string): Container | undefined {
    const declaration = this.declarationsInScope().find((d) => nameOf(d) === name);
    return declaration?.kind === "class" || declaration?.kind === "object" ? declaration : undefined;
  }

  // --- Types ---

  private types(): Completion[] {
    const parameters = this.path.flatMap(({ node }) => (node.typeParameters as readonly ast.TypeParameter[] | undefined) ?? []);
    const localTypes = this.locals().filter((l) => l.kind === "class");
    const isType = (c: Completion) => c.kind !== "function" && c.kind !== "property";
    return [
      ...parameters.map((p): Completion => ({ label: p.name.text, kind: "typeParameter" })),
      ...localTypes.map((l): Completion => ({ label: l.name, kind: "class" })),
      ...this.declarationsInScope().flatMap((d) => this.describe(d)).filter(isType).map(withoutCall),
      ...COMMON_TYPES,
      ...spaced("suspend"),
      // By convention, types are what's capitalised.
      ...[...(this.options.words ?? [])].filter((w) => /^\p{Lu}/u.test(w)).map((label): Completion => ({ label, kind: "word" })),
    ];
  }

  private nestedTypes(name: string): Completion[] {
    const members = this.container(name)?.members ?? [];
    return members.filter(isStatic).flatMap((m) => this.describe(m)).map(withoutCall);
  }

  // --- Describing declarations ---

  /** Types that `this` is known to have here, by name. */
  private receiverTypes(): Set<string | undefined> {
    return (this.foundReceiverTypes ??= new Set(
      this.path.map(({ node }) =>
        node.kind === "function" || node.kind === "property"
          ? typeName((node as unknown as ast.FunctionDeclaration).receiver)
          : node.kind === "class" || node.kind === "object"
            ? nameOf(node as unknown as Container)
            : undefined,
      ),
    ));
  }

  /** An extension can't be used on its own unless `this` is something it extends. */
  private isUsable(receiver: ast.TypeNode | undefined): boolean {
    const name = typeName(receiver);
    return !receiver || (name !== undefined && this.receiverTypes().has(name));
  }

  private describe(declaration: ast.Statement): Completion[] {
    switch (declaration.kind) {
      case "class": {
        const { name, parameters, modifiers, isInterface } = declaration;
        if (!name) {
          return [];
        }
        const kind = isInterface ? "interface" : modifiers.includes("enum") ? "enum" : "class";
        const isCallable = kind === "class" && !modifiers.includes("abstract") && !modifiers.includes("sealed");
        const signature = isCallable ? this.parametersDetail(parameters ?? []) : undefined;
        return [signature === undefined ? { label: name.text, kind } : { ...functionCompletion(name.text, signature), kind }];
      }
      case "object":
        return declaration.name ? [{ label: declaration.name.text, kind: "object" }] : [];
      case "typeAlias":
        return declaration.name ? [{ label: declaration.name.text, kind: "typealias", detail: this.typeDetail(declaration.type) }] : [];
      case "function":
        return declaration.name && this.isUsable(declaration.receiver)
          ? [functionCompletion(declaration.name.text, this.parametersDetail(declaration.parameters) + (this.typeDetail(declaration.returnType) ?? ""), takesOnlyLambda(declaration.parameters))]
          : [];
      case "property": {
        const { variable, receiver } = declaration;
        return !this.isUsable(receiver)
          ? []
          : [variable, ...(variable.components ?? [])]
              .filter((v) => v.name)
              .map((v) => ({ label: v.name!.text, kind: "property", detail: this.typeDetail(v.type) }));
      }
      default:
        return [];
    }
  }

  private parametersDetail(parameters: readonly ast.Parameter[]): string {
    return `(${parameters.map((p) => (p.name?.text ?? "_") + (this.typeDetail(p.type) ?? "")).join(", ")})`;
  }

  private typeDetail(type: ast.TypeNode | undefined): string | undefined {
    return type && type.kind !== "error" ? `: ${this.source.slice(type.start, type.end).replace(/\s+/g, " ")}` : undefined;
  }

  // --- Where the marker is ---

  /** The innermost node around the marker that passes, whether or not the marker made it into the tree. */
  private enclosing(accept: (node: TreeObject) => boolean): TreeObject | undefined {
    if (this.path.length > 0) {
      return this.path.map(({ node }) => node).findLast(accept);
    }
    let found: TreeObject | undefined;
    const visit = (value: unknown): void => {
      for (const child of childrenOf(value)) {
        if (contains(child, this.start)) {
          if (child.kind !== undefined && accept(child)) {
            found = child;
          }
          visit(child);
        }
      }
    };
    visit(this.file);
    return found;
  }

  /** In the braces of a class or function, rather than its header. */
  private isInBody(node: TreeObject): boolean {
    if (node.kind === "function") {
      return contains(node.body, this.start);
    }
    const { bodyStart } = node as unknown as Container;
    return bodyStart !== undefined && bodyStart < this.start;
  }

  /** At the start of a statement, where a declaration or loop could go. */
  private isStatement(): boolean {
    return this.path.some(({ node, key }, i) => {
      const parent = this.path[i - 1]?.node;
      return (
        node.start === this.start &&
        (key === "statements" || key === "thenBranch" || key === "elseBranch" || (key === "body" && parent?.kind !== "function"))
      );
    });
  }

  private isWhenCondition(): boolean {
    return this.path.some(({ node, key }) => key === "entries" && node.conditions !== undefined && node.start === this.start);
  }

  private isShortTemplate(): boolean {
    return this.source[this.start - 1] === "$";
  }

  private isLineStart(): boolean {
    return this.index <= 0 || this.tokens[this.index].newlineBefore;
  }

  private text(offset: number): string {
    return this.tokens[this.index + offset]?.text ?? "";
  }
}

/** Tokens of the code the marker is part of, or undefined if it's in a comment, plain text or a number. */
function codeAround(source: string, start: number, from = 0, to = source.length): Token[] | undefined {
  const tokens = tokenize(source.slice(from, to)).map((t) => ({ ...t, start: t.start + from, end: t.end + from }));
  const token = tokens.find((t) => t.end > start);
  if (!token || token.start > start) {
    return undefined;
  }
  if (token.start === start) {
    return tokens;
  }
  if (token.kind !== "string") {
    return undefined;
  }
  const template = readString(source.slice(0, to), token.start).templates.find((t) => t.codeStart <= start && start < t.codeEnd);
  return template && codeAround(source, start, template.codeStart, template.codeEnd);
}

function childrenOf(value: unknown): TreeObject[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.values(value).flatMap((child: unknown) =>
    Array.isArray(child) ? child.filter((c) => typeof c === "object") : typeof child === "object" && child !== null ? [child as TreeObject] : [],
  );
}

function contains(node: unknown, offset: number): boolean {
  const { start, end } = (node ?? {}) as Partial<ast.Node>;
  // Some parts of the tree, such as one of a dotted type's, have no range of their own.
  return typeof node === "object" && node !== null && (start === undefined || end === undefined || (start <= offset && offset <= end));
}

function findMarker(node: TreeObject, start: number, key = ""): Path | undefined {
  if (!contains(node, start)) {
    return undefined;
  }
  if ((node.text === MARKER && node.start === start) || (node.kind === "binary" && node.operator === MARKER)) {
    return [{ node, key }];
  }
  for (const [childKey, value] of Object.entries(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (typeof child === "object" && child !== null) {
        const found = findMarker(child as TreeObject, start, childKey);
        if (found) {
          return [{ node, key }, ...found];
        }
      }
    }
  }
  return undefined;
}

/** Usable through the class's name, without an instance. */
function isStatic(member: ast.Statement): boolean {
  return (member.kind === "class" && !member.modifiers.includes("inner")) || member.kind === "object" || member.kind === "typeAlias";
}

function companionMembers(container: Container): ast.Statement[] {
  return container.members.flatMap((m) => (m.kind === "object" && m.modifiers.includes("companion") ? m.members : []));
}

function nameOf(declaration: ast.Statement): string | undefined {
  return declaration.kind === "class" || declaration.kind === "object" ? declaration.name?.text : undefined;
}

/** `Map` for the type `Map<K, V>?`. */
function typeName(type: ast.TypeNode | undefined): string | undefined {
  return type?.kind === "nullableType" ? typeName(type.type) : type?.kind === "userType" ? type.parts[type.parts.length - 1].name.text : undefined;
}

function takesOnlyLambda(parameters: readonly ast.Parameter[]): boolean {
  return parameters.length === 1 && parameters[0].type?.kind === "functionType";
}

/** Inserts the parentheses too, with the cursor between them if there's anything to pass. */
function functionCompletion(name: string, detail = "()", takesLambda = false): Completion {
  const insertText = takesLambda ? `${name} { $0 }` : detail.startsWith("()") ? `${name}()` : `${name}($1)$0`;
  return { label: name, kind: "function", detail, insertText, isSnippet: insertText.includes("$") };
}

/** Just the name, where it isn't being called or already has its parentheses. */
function withoutCall(completion: Completion): Completion {
  const { label, kind, detail } = completion;
  return kind === "keyword" || kind === "block" ? completion : { label, kind, detail };
}
