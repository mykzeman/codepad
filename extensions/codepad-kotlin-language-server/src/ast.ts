/**
 * The syntax tree parseKotlin() produces. Code that is missing or broken is
 * an absent field or an "error" node, never an exception, so anything
 * walking the tree has to expect gaps.
 */

export interface Node {
  /** Offsets into the source, end exclusive. */
  readonly start: number;
  readonly end: number;
}

export interface Name extends Node {
  /** As written, so a backticked name keeps its backticks. */
  readonly text: string;
}

export interface KotlinFile extends Node {
  readonly kind: "file";
  readonly annotations: readonly Annotation[];
  readonly packageName: readonly Name[];
  readonly imports: readonly Import[];
  /** Only declarations, except in a .kts script. */
  readonly statements: readonly Statement[];
}

export interface Import extends Node {
  readonly path: readonly Name[];
  readonly isWildcard: boolean;
  readonly alias?: Name;
}

export interface Annotation extends Node {
  /** Where it applies, as in `@get:Rule`. */
  readonly target?: string;
  readonly path: readonly Name[];
  readonly arguments: readonly Argument[];
}

export interface Modifiers {
  readonly annotations: readonly Annotation[];
  /** `private`, `suspend`, ... */
  readonly modifiers: readonly string[];
}

// --- Types ---

export type TypeNode = UserType | FunctionType | NullableType | IntersectionType | ErrorNode;

export interface UserType extends Node {
  readonly kind: "userType";
  /** One part for `String`, two for `Map.Entry<K, V>`. */
  readonly parts: readonly { readonly name: Name; readonly typeArguments: readonly TypeArgument[] }[];
}

export interface TypeArgument extends Node {
  /** Absent for `*`. */
  readonly type?: TypeNode;
}

export interface FunctionType extends Node {
  readonly kind: "functionType";
  readonly receiver?: TypeNode;
  readonly parameters: readonly { readonly name?: Name; readonly type: TypeNode }[];
  readonly returnType: TypeNode;
}

export interface NullableType extends Node {
  readonly kind: "nullableType";
  readonly type: TypeNode;
}

/** `T & Any`. */
export interface IntersectionType extends Node {
  readonly kind: "intersectionType";
  readonly left: TypeNode;
  readonly right: TypeNode;
}

export interface TypeParameter extends Node {
  readonly name: Name;
  readonly bound?: TypeNode;
}

// --- Declarations ---

export type Declaration =
  | ClassDeclaration
  | ObjectDeclaration
  | FunctionDeclaration
  | PropertyDeclaration
  | TypeAliasDeclaration
  | ConstructorDeclaration
  | InitializerDeclaration;

interface DeclarationNode extends Node, Modifiers {}

export interface ClassDeclaration extends DeclarationNode {
  readonly kind: "class";
  readonly isInterface: boolean;
  readonly name?: Name;
  readonly typeParameters: readonly TypeParameter[];
  /** The primary constructor's; absent if it isn't written out. */
  readonly parameters?: readonly Parameter[];
  readonly supertypes: readonly Supertype[];
  readonly entries: readonly EnumEntry[];
  /** Where its "{" is, if it has a body. */
  readonly bodyStart?: number;
  readonly members: readonly Statement[];
}

export interface Supertype extends Node {
  readonly type: TypeNode;
  /** Absent for an interface, which isn't called. */
  readonly arguments?: readonly Argument[];
  readonly delegate?: Expression;
}

export interface EnumEntry extends DeclarationNode {
  readonly name: Name;
  readonly arguments: readonly Argument[];
  readonly members: readonly Statement[];
}

/** Also an object expression, which has no name. */
export interface ObjectDeclaration extends DeclarationNode {
  readonly kind: "object";
  readonly name?: Name;
  readonly supertypes: readonly Supertype[];
  /** Where its "{" is, if it has a body. */
  readonly bodyStart?: number;
  readonly members: readonly Statement[];
}

/** Also an anonymous function, which has no name. */
export interface FunctionDeclaration extends DeclarationNode {
  readonly kind: "function";
  readonly name?: Name;
  readonly typeParameters: readonly TypeParameter[];
  readonly receiver?: TypeNode;
  readonly parameters: readonly Parameter[];
  readonly returnType?: TypeNode;
  /** A block, or the expression after "=". */
  readonly body?: Expression;
}

export interface Parameter extends DeclarationNode {
  readonly name?: Name;
  /** Declared with `val` or `var`, making it a property of the class. */
  readonly isProperty: boolean;
  /** Declared with `var`. */
  readonly isMutable: boolean;
  readonly type?: TypeNode;
  readonly defaultValue?: Expression;
}

/** A variable being declared: one name, or several for `val (a, b) = pair`. */
export interface Variable extends Node {
  readonly name?: Name;
  readonly type?: TypeNode;
  readonly components?: readonly Variable[];
}

export interface PropertyDeclaration extends DeclarationNode {
  readonly kind: "property";
  readonly isMutable: boolean;
  readonly typeParameters: readonly TypeParameter[];
  readonly receiver?: TypeNode;
  readonly variable: Variable;
  readonly initializer?: Expression;
  /** The expression after `by`. */
  readonly delegate?: Expression;
  readonly accessors: readonly Accessor[];
}

export interface Accessor extends DeclarationNode {
  readonly name: Name;
  readonly parameters: readonly Parameter[];
  readonly body?: Expression;
}

export interface TypeAliasDeclaration extends DeclarationNode {
  readonly kind: "typeAlias";
  readonly name?: Name;
  readonly typeParameters: readonly TypeParameter[];
  readonly type?: TypeNode;
}

/** A secondary constructor. */
export interface ConstructorDeclaration extends DeclarationNode {
  readonly kind: "constructor";
  readonly parameters: readonly Parameter[];
  /** Arguments of `: this(...)` or `: super(...)`. */
  readonly delegateArguments: readonly Argument[];
  readonly body?: Block;
}

/** `init { ... }`. */
export interface InitializerDeclaration extends DeclarationNode {
  readonly kind: "initializer";
  readonly body: Block;
}

// --- Statements and expressions ---

export type Statement = Declaration | Assignment | Expression;

export interface Assignment extends Node {
  readonly kind: "assignment";
  readonly operator: string;
  readonly target: Expression;
  readonly value: Expression;
}

export type Expression =
  | ErrorNode
  | NameExpression
  | LiteralExpression
  | StringExpression
  | ThisExpression
  | ParenthesizedExpression
  | CollectionLiteral
  | UnaryExpression
  | BinaryExpression
  | TypeCheckExpression
  | MemberExpression
  | CallExpression
  | IndexExpression
  | CallableReference
  | LambdaExpression
  | Block
  | IfExpression
  | WhenExpression
  | TryExpression
  | ForLoop
  | WhileLoop
  | JumpExpression
  | LabeledExpression
  | FunctionDeclaration
  | ObjectDeclaration;

/** Something should have been here, and has been reported. */
export interface ErrorNode extends Node {
  readonly kind: "error";
}

export interface NameExpression extends Name {
  readonly kind: "name";
}

export interface LiteralExpression extends Node {
  readonly kind: "literal";
  readonly type: "number" | "char" | "boolean" | "null";
}

export interface StringExpression extends Node {
  readonly kind: "string";
  /** The expressions in its templates. */
  readonly templates: readonly Expression[];
}

export interface ThisExpression extends Node {
  readonly kind: "this" | "super";
  readonly label?: Name;
}

export interface ParenthesizedExpression extends Node {
  readonly kind: "parenthesized";
  readonly expression: Expression;
}

/** `[a, b]`, for annotation arguments. */
export interface CollectionLiteral extends Node {
  readonly kind: "collection";
  readonly elements: readonly Expression[];
}

export interface UnaryExpression extends Node {
  readonly kind: "unary";
  readonly operator: string;
  readonly isPrefix: boolean;
  readonly operand: Expression;
}

export interface BinaryExpression extends Node {
  readonly kind: "binary";
  /** The function's name for an infix call such as `a to b`. */
  readonly operator: string;
  readonly left: Expression;
  readonly right: Expression;
}

export interface TypeCheckExpression extends Node {
  readonly kind: "typeCheck";
  readonly operator: "is" | "!is" | "as" | "as?";
  readonly expression: Expression;
  readonly type: TypeNode;
}

export interface MemberExpression extends Node {
  readonly kind: "member";
  readonly receiver: Expression;
  /** Written with "?.". */
  readonly isSafe: boolean;
  /** Absent in half-typed code: `customer.` */
  readonly name?: Name;
}

export interface CallExpression extends Node {
  readonly kind: "call";
  readonly callee: Expression;
  readonly typeArguments: readonly TypeArgument[];
  /** Including a trailing lambda. */
  readonly arguments: readonly Argument[];
}

export interface Argument extends Node {
  readonly name?: Name;
  readonly value: Expression;
}

export interface IndexExpression extends Node {
  readonly kind: "index";
  readonly receiver: Expression;
  readonly indices: readonly Expression[];
}

/** `String::length`, `::main` or `String::class`. */
export interface CallableReference extends Node {
  readonly kind: "reference";
  readonly receiver?: Expression;
  readonly name?: Name;
}

export interface LambdaExpression extends Node {
  readonly kind: "lambda";
  /** Absent when there's no "->", so that `it` may be available. */
  readonly parameters?: readonly Variable[];
  readonly statements: readonly Statement[];
}

export interface Block extends Node {
  readonly kind: "block";
  readonly statements: readonly Statement[];
}

export interface IfExpression extends Node {
  readonly kind: "if";
  readonly condition: Expression;
  readonly thenBranch?: Statement;
  readonly elseBranch?: Statement;
}

export interface WhenExpression extends Node {
  readonly kind: "when";
  readonly subject?: Statement;
  readonly entries: readonly WhenEntry[];
}

export interface WhenEntry extends Node {
  readonly isElse: boolean;
  readonly conditions: readonly WhenCondition[];
  readonly guard?: Expression;
  readonly body?: Statement;
}

export type WhenCondition =
  | { readonly kind: "expression" | "in" | "!in"; readonly expression: Expression }
  | { readonly kind: "is" | "!is"; readonly type: TypeNode };

export interface TryExpression extends Node {
  readonly kind: "try";
  readonly body: Block;
  readonly catches: readonly { readonly parameter?: Parameter; readonly body: Block }[];
  readonly finallyBody?: Block;
}

export interface ForLoop extends Node {
  readonly kind: "for";
  readonly variable: Variable;
  readonly iterable: Expression;
  readonly body?: Statement;
}

export interface WhileLoop extends Node {
  readonly kind: "while" | "doWhile";
  readonly condition: Expression;
  readonly body?: Statement;
}

export interface JumpExpression extends Node {
  readonly kind: "return" | "throw" | "break" | "continue";
  readonly label?: Name;
  readonly value?: Expression;
}

export interface LabeledExpression extends Node {
  readonly kind: "labeled";
  readonly label: Name;
  readonly expression: Expression;
}
