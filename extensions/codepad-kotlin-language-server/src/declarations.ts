import type { Token } from "./lexer";
import { TokenCursor } from "./tokenCursor";

export type DeclarationKind =
  | "class"
  | "interface"
  | "object"
  | "enum"
  | "enumEntry"
  | "function"
  | "constructor"
  | "property"
  | "typealias";

export interface Declaration {
  /** As written in the source, so a backticked name keeps its backticks and can be inserted as a reference. */
  readonly name: string;
  readonly kind: DeclarationKind;
  /** The part of the signature after the name, e.g. "(a: Int): String" or ": Int". */
  readonly detail?: string;
  /** Offsets of the whole declaration including modifiers and body, end exclusive. */
  readonly start: number;
  readonly end: number;
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly children: readonly Declaration[];
}

/**
 * Finds the declarations in a Kotlin file: top-level ones, and class
 * members nested under their class. Function bodies and initializers are
 * skipped over, so locals are not reported.
 *
 * This is not a full Kotlin parser and does not report syntax errors.
 * Anything it doesn't recognise is stepped over.
 */
export function parseDeclarations(source: string): Declaration[] {
  return new Parser(source).parseFile();
}

class Parser extends TokenCursor {
  parseFile(): Declaration[] {
    const declarations: Declaration[] = [];
    while (this.pos < this.tokens.length) {
      this.parseMembers(declarations);
      this.pos++; // A stray "}".
    }
    return declarations;
  }

  /** Parses declarations into `out` up to, not including, an unmatched "}" or the end of the file. */
  private parseMembers(out: Declaration[]): void {
    while (this.pos < this.tokens.length && !this.at("}")) {
      const start = this.pos;
      const modifiers = this.skipModifiers();
      if (!this.parseDeclaration(start, modifiers, out) && this.pos === start) {
        this.skipOne();
      }
    }
  }

  /** Returns false, having consumed nothing, if there is no declaration here. */
  private parseDeclaration(start: number, modifiers: ReadonlySet<string>, out: Declaration[]): boolean {
    switch (this.text()) {
      case "package":
      case "import":
        this.pos++;
        while (this.pos < this.tokens.length && !this.tokens[this.pos].newlineBefore && !this.at(";")) {
          this.pos++;
        }
        return true;
      case "class":
      case "interface":
        this.parseClass(start, modifiers, out);
        return true;
      case "object":
        this.parseObject(start, modifiers, out);
        return true;
      case "fun":
        if (this.text(1) === "interface") {
          this.pos++;
          this.parseClass(start, modifiers, out);
        } else {
          this.parseFunction(start, out);
        }
        return true;
      case "val":
      case "var":
        this.parseProperty(start, out);
        return true;
      case "typealias":
        this.parseTypeAlias(start, out);
        return true;
      case "constructor":
        if (this.text(1) !== "(") {
          return false;
        }
        this.parseConstructor(start, out);
        return true;
      default:
        return false;
    }
  }

  private parseClass(start: number, modifiers: ReadonlySet<string>, out: Declaration[]): void {
    const isInterface = this.at("interface");
    this.pos++;
    const name = this.takeName();
    if (!name) {
      return;
    }
    const detailStart = this.pos;
    const parameters = this.skipClassHeader();
    // `val`/`var` parameters of a primary constructor are properties of the class.
    const children = parameters
      .filter((p) => p.isProperty)
      .map((p) => this.declaration("property", p.name, p.from, p.detail, [], p.to));
    const detail = this.textBetween(detailStart, this.pos);
    this.parseClassBody(modifiers.has("enum"), children);
    const kind = isInterface ? "interface" : modifiers.has("enum") ? "enum" : "class";
    out.push(this.declaration(kind, name, start, detail, children));
  }

  private parseObject(start: number, modifiers: ReadonlySet<string>, out: Declaration[]): void {
    const keyword = this.tokens[this.pos++];
    const name = this.takeName();
    const detailStart = this.pos;
    this.skipHeader();
    const detail = this.textBetween(detailStart, this.pos);
    const children: Declaration[] = [];
    this.parseClassBody(false, children);

    if (name) {
      out.push(this.declaration("object", name, start, detail, children));
    } else if (modifiers.has("companion")) {
      out.push({ ...this.declaration("object", keyword, start, detail, children), name: "Companion" });
    }
    // Otherwise it's an anonymous object expression, which declares nothing.
  }

  private parseClassBody(isEnum: boolean, out: Declaration[]): void {
    if (!this.at("{")) {
      return;
    }
    this.pos++;
    if (isEnum) {
      this.parseEnumEntries(out);
    }
    this.parseMembers(out);
    if (this.at("}")) {
      this.pos++;
    }
  }

  private parseEnumEntries(out: Declaration[]): void {
    while (this.pos < this.tokens.length) {
      const start = this.pos;
      while (this.at("@")) {
        this.skipAnnotation();
      }
      if (this.tokens[this.pos]?.kind !== "identifier" || !this.looksLikeEnumEntry()) {
        this.pos = start;
        return;
      }
      const name = this.tokens[this.pos++];
      const detailStart = this.pos;
      if (this.at("(")) {
        this.skipGroup();
      }
      const detail = this.textBetween(detailStart, this.pos);
      const children: Declaration[] = [];
      this.parseClassBody(false, children);
      out.push(this.declaration("enumEntry", name, start, detail, children));
      if (!this.at(",")) {
        return;
      }
      this.pos++;
    }
  }

  /** Tells the entry `A` from a member such as `private val x` when the ";" between them is missing. */
  private looksLikeEnumEntry(): boolean {
    const next = this.tokens[this.pos + 1];
    return !next || next.newlineBefore || [",", ";", "(", "{", "}"].includes(next.text);
  }

  private parseConstructor(start: number, out: Declaration[]): void {
    const keyword = this.tokens[this.pos++];
    const detailStart = this.pos;
    this.skipGroup();
    const detail = this.textBetween(detailStart, this.pos);
    this.skipHeader(); // `: this(...)` or `: super(...)`
    if (this.at("{")) {
      this.skipGroup();
    }
    out.push(this.declaration("constructor", keyword, start, detail, []));
  }

  private parseFunction(start: number, out: Declaration[]): void {
    this.pos++;
    this.skipTypeArguments();
    const name = this.takeCallableName();
    const detailStart = this.pos;
    if (this.at("(")) {
      this.skipGroup();
    }
    this.skipHeader();
    const detail = this.textBetween(detailStart, this.pos);
    this.skipBody();
    if (name) {
      out.push(this.declaration("function", name, start, detail, []));
    }
  }

  private parseProperty(start: number, out: Declaration[]): void {
    this.pos++;
    this.skipTypeArguments();

    // Destructuring, which is legal at the top level of a .kts script.
    if (this.at("(")) {
      const open = this.pos;
      this.skipGroup();
      const close = this.pos;
      this.skipInitializer();
      for (const { name, from, to, detail } of this.readParameters(open, close)) {
        out.push(this.declaration("property", name, from, detail, [], to));
      }
      return;
    }

    const name = this.takeCallableName();
    if (!name) {
      return;
    }
    const detailStart = this.pos;
    this.skipHeader(() => this.at("by") || this.atAccessor());
    const detail = this.textBetween(detailStart, this.pos);
    this.skipInitializer();
    while (this.atAccessor()) {
      this.skipModifiers();
      this.pos++;
      if (this.at("(")) {
        this.skipGroup();
        this.skipHeader();
        this.skipBody();
      }
    }
    out.push(this.declaration("property", name, start, detail, []));
  }

  private parseTypeAlias(start: number, out: Declaration[]): void {
    this.pos++;
    const name = this.takeName();
    if (!name) {
      return;
    }
    const detailStart = this.pos;
    this.skipTypeArguments();
    if (this.at("=")) {
      this.pos++;
      this.skipHeader();
    }
    out.push(this.declaration("typealias", name, start, this.textBetween(detailStart, this.pos), []));
  }

  private declaration(
    kind: DeclarationKind,
    name: Token,
    start: number,
    detail: string | undefined,
    children: readonly Declaration[],
    end = this.pos,
  ): Declaration {
    return {
      name: name.text,
      kind,
      detail,
      start: this.tokens[start].start,
      end: this.tokens[end - 1].end,
      nameStart: name.start,
      nameEnd: name.end,
      children,
    };
  }
}
