import type * as ast from "./ast";
import { readString, tokenize, type Token } from "./lexer";
import { calledName, type Use } from "./binder";
import { FileModel } from "./fileModel";
import { importEdit, type TextInsertion } from "./imports";
import type { ParseOptions } from "./parser";
import { Project, isType } from "./project";
import type { KotlinSymbol, SymbolKind } from "./symbols";
import type { Type } from "./types";

export type CompletionKind = SymbolKind | "package" | "keyword" | "block" | "word";

export interface Completion {
  readonly label: string;
  readonly kind: CompletionKind;
  /** The part of the signature after the name, e.g. ": Int". */
  readonly detail?: string;
  /** What to insert, if not the label. */
  readonly insertText?: string;
  /** `insertText` is in snippet syntax, with $1 where the cursor goes. */
  readonly isSnippet?: boolean;
  /** Where it's from, if it has to be imported. */
  readonly importedFrom?: string;
  /** What else to insert: its import, or the "?" of "?.". */
  readonly edits?: readonly TextInsertion[];
}

/** A code template from Codepad's language rules, in snippet syntax. */
export interface CodeBlock {
  readonly id: string;
  readonly label: string;
  readonly template: string;
}

export interface CompletionOptions extends ParseOptions {
  /** The rest of the project and its libraries. */
  readonly project?: Project;
  /** Which of the project's files this is. */
  readonly uri?: string;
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
  const found = new Completer(marked, start, source.slice(start, offset), tokens, { ...options, words }).run();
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

/** The names a Kotlin file uses most without importing, which go before the rest of the standard library. */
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
  private readonly project: Project;
  private readonly model: FileModel;
  private readonly file: ast.KotlinFile;
  private readonly path: Path;
  /** The marker as a name that's being used. Undefined where it's something else. */
  private readonly use: Use | undefined;
  /** Index of the marker in `tokens`. */
  private readonly index: number;

  constructor(
    private readonly source: string,
    private readonly start: number,
    private readonly typed: string,
    /** Of the code the marker is directly in: the file, or one string template. */
    private readonly tokens: readonly Token[],
    private readonly options: CompletionOptions,
  ) {
    this.project = options.project ?? new Project();
    this.model = new FileModel(this.project, options.uri ?? "", source, options);
    this.file = this.model.tree;
    this.use = this.model.uses.find((u) => u.start === start);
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
      const names = receiver ? this.members(receiver) : this.visible().map(describe).filter((c) => c.kind === "function" || c.kind === "property" || c.kind === "class");
      return [...names, ...(receiver ? [keyword("class")] : [])].map(withoutCall);
    }
    if (this.use?.role === "type") {
      return this.use.prefix!.length === 0 ? this.types() : this.nestedTypes(this.use.prefix!);
    }
    if (this.use?.role === "import") {
      return this.importPath(this.use.prefix!);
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
    const names = this.names(() => true, [...COMMON_FUNCTIONS, ...COMMON_TYPES]);
    if (this.isShortTemplate()) {
      // `$name` takes nothing but a name.
      return names.filter((c) => c.kind === "variable" || c.kind === "parameter" || c.kind === "property");
    }
    const visible = this.text(1) === "(" || this.text(1) === "{" ? names.map(withoutCall) : names;
    return [...this.argumentNames(), ...visible, ...this.valueKeywords(), ...words];
  }

  private valueKeywords(): Completion[] {
    const keywords = [...VALUE_KEYWORDS];
    const isInExtension = (n: TreeObject) => n.receiver !== undefined && (n.kind === "function" || n.kind === "property");
    if (this.thisTypes().length > 0 || this.enclosing((n) => n.kind === "class" || n.kind === "object" || isInExtension(n))) {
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

  /** `name = ` for each parameter of a function or class, inside a call to it. */
  private argumentNames(): Completion[] {
    const at = this.path.findLastIndex(({ node }) => node.kind === "call");
    // The call, then one of its arguments, then the marker as that argument's whole value.
    const isDirect = this.path.length === at + 3 && this.path[at + 1].node.name === undefined;
    const call = this.path[at]?.node as unknown as ast.CallExpression | undefined;
    if (!call || !isDirect || this.path[at + 1].key !== "arguments") {
      return [];
    }
    const used = new Set(call.arguments.map((a) => a.name?.text));
    return this.model
      .called(calledName(call.callee)?.start ?? -1)
      .flatMap(({ file, parameters = [] }) => (file.isLibrary ? parameters.filter((p) => p.isOptional) : parameters))
      .filter((p) => !used.has(p.name))
      .map((p) => ({ label: `${p.name} =`, kind: "parameter", insertText: `${p.name} = ` }));
  }

  /** Symbols usable here on their own, nearest first. */
  private visible(): KotlinSymbol[] {
    if (!this.use) {
      return [];
    }
    const { scope } = this.use;
    const ranks = this.thisTypes().map((t) => this.model.extensionRank(t));
    return [...this.model.levels(scope, this.start)]
      .flatMap((level) => withoutOverloads(level ?? []))
      .filter((s) => s.receiver === undefined || ranks.some((rankOf) => rankOf(s) !== undefined));
  }

  private thisTypes(): Type[] {
    return this.use ? this.model.thisTypes(this.use.scope, this.start) : [];
  }

  /** With the type of a variable, even if it isn't written out. */
  private describe(symbol: KotlinSymbol): Completion {
    const completion = describe(symbol);
    const isValue = symbol.kind === "variable" || symbol.kind === "parameter" || symbol.kind === "property";
    const type = isValue && !completion.detail ? this.model.types.show(this.model.typeOfSymbol(symbol)) : undefined;
    return type ? { ...completion, detail: `: ${type}` } : completion;
  }

  /** What can be used here: the project's own names, `common` ones, the rest of the library, then those needing an import. */
  private names(accept: (symbol: KotlinSymbol) => boolean, common: readonly Completion[]): Completion[] {
    const visible = this.visible().filter(accept);
    const isLibrary = (s: KotlinSymbol) => s.file.isLibrary;
    return [
      ...visible.filter((s) => !isLibrary(s)).map((s) => this.describe(s)),
      ...common,
      ...visible.filter(isLibrary).map(describe),
      ...this.needingImport(this.project.importable(this.model.file).filter((s) => s.receiver === undefined && accept(s))),
    ];
  }

  /** There are thousands, so only those that start like what's been typed. */
  private needingImport(symbols: readonly KotlinSymbol[]): Completion[] {
    const initial = this.typed.charAt(0).toLowerCase();
    return withoutOverloads(symbols)
      .filter((s) => initial !== "" && s.name.charAt(0).toLowerCase() === initial)
      .map((s) => ({
        ...describe(s),
        importedFrom: s.file.packageName,
        edits: [importEdit(this.file, this.source, `${s.file.packageName}.${quoted(s.name)}`)],
      }));
  }

  // --- After a dot ---

  private members(receiver: ast.Expression): Completion[] {
    const target = this.model.typeOf(receiver);
    if (!target) {
      return []; // Needs its type.
    }
    if (target.kind === "package") {
      return this.packageContents(target.name).filter((c) => c.kind !== "package" || !c.label.includes("."));
    }
    const { file } = this.model;
    const own = this.model.membersOf(target).filter((m) => m.file.uri === file.uri || !/\b(private|protected)\b/.test(m.modifiers.join(" ")));
    if (target.kind === "static") {
      return withoutOverloads(own).map(describe);
    }
    const { type } = target;
    const extensions = this.model.extensionsOf(type, undefined, this.use).sort((a, b) => usefulness(a) - usefulness(b));
    const anys = this.project.find(["kotlin", "Any"], file).flatMap((s) => s.members);
    const members = withoutOverloads([...own, ...extensions.filter((s) => this.project.isVisible(s, file))]);
    // Operators are mostly written as symbols.
    const isOperator = (s: KotlinSymbol) => s.modifiers.includes("operator");
    const found = [
      ...members.filter((s) => !isOperator(s)).map((s) => this.describe(s)),
      ...[...anys, ...members.filter(isOperator)].map(describe),
      ...this.needingImport(extensions.filter((s) => !this.project.isVisible(s, file))),
    ];
    if (!type.isNullable || this.text(-1) !== ".") {
      return found;
    }
    // On something that may be null, only a few extensions can do without "?.".
    const takesNull = new Set(extensions.filter((s) => s.receiverType?.isNullable).map((s) => s.name));
    const question: TextInsertion = { offset: this.tokens[this.index - 1].start, text: "?" };
    return found.map((c) => (takesNull.has(c.label) ? c : { ...c, edits: [...(c.edits ?? []), question] }));
  }

  // --- Types and packages ---

  private types(): Completion[] {
    return [
      ...this.names(isType, COMMON_TYPES).map(withoutCall),
      ...spaced("suspend"),
      // By convention, types are what's capitalised.
      ...[...(this.options.words ?? [])].filter((w) => /^\p{Lu}/u.test(w)).map((label): Completion => ({ label, kind: "word" })),
    ];
  }

  private nestedTypes(prefix: readonly string[]): Completion[] {
    const outer = this.model.typeInScope(prefix, this.use?.scope, this.start);
    const found = outer ? this.project.statics(outer).filter(isType).map(describe) : this.packageContents(prefix.join("."));
    return found.filter((c) => c.kind !== "function" && c.kind !== "property").map(withoutCall);
  }

  private importPath(prefix: readonly string[]): Completion[] {
    const inClass = prefix.length > 0 ? this.project.find(prefix, this.model.file).flatMap((s) => this.project.statics(s)) : [];
    return [...this.packageContents(prefix.join(".")), ...inClass.map(describe)].map(withoutCall);
  }

  private packageContents(name: string): Completion[] {
    const symbols = name === "" ? [] : this.project.inPackage(name, this.model.file);
    return [...this.project.subpackages(name).map((label): Completion => ({ label, kind: "package" })), ...withoutOverloads(symbols).map(describe)];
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

const SCOPE_FUNCTIONS = ["let", "also", "apply", "run", "takeIf"];

/** Puts what works on anything at all last, after the few of those that are used all the time. */
function usefulness({ name, receiver }: KotlinSymbol): number {
  const index = SCOPE_FUNCTIONS.indexOf(name);
  return receiver !== "Any" ? 0 : index === -1 ? 100 : 1 + index;
}

/** Of functions with the same name, keeps the first that takes something. */
function withoutOverloads(symbols: readonly KotlinSymbol[]): KotlinSymbol[] {
  const chosen = new Map<string, KotlinSymbol>();
  for (const symbol of symbols) {
    const other = chosen.get(symbol.name);
    if (!other || (other.kind === "function" && other.parameters?.length === 0 && symbol.kind === "function")) {
      chosen.set(symbol.name, symbol);
    }
  }
  return [...chosen.values()];
}

function describe({ name, kind, modifiers, detail, parameters = [] }: KotlinSymbol): Completion {
  const label = quoted(name);
  if (kind === "function") {
    return functionCompletion(label, detail, parameters.length === 1 && parameters[0].takesFunction);
  }
  const isCallable = kind === "class" && !modifiers.includes("abstract") && !modifiers.includes("sealed") && !modifiers.includes("annotation");
  return isCallable ? { ...functionCompletion(label, detail), kind } : { label, kind, detail: kind === "class" ? undefined : detail };
}

/** Inserts the parentheses too, with the cursor between them if there's anything to pass. */
function functionCompletion(name: string, detail = "()", takesLambda = false): Completion {
  const insertText = takesLambda ? `${name} { $0 }` : detail.startsWith("()") ? `${name}()` : `${name}($1)$0`;
  return { label: name, kind: "function", detail, insertText, isSnippet: insertText.includes("$") };
}

/** Just the name, where it isn't being called or already has its parentheses. */
function withoutCall(completion: Completion): Completion {
  const { kind } = completion;
  return kind === "keyword" || kind === "block" ? completion : { ...completion, insertText: undefined, isSnippet: undefined };
}

/** In backticks, if it wouldn't be a name without them. */
function quoted(name: string): string {
  const [token, ...others] = tokenize(name);
  return token?.kind === "identifier" && others.length === 0 ? name : `\`${name}\``;
}
