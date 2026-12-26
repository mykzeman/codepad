# @codepad/kotlin-language-server

A Kotlin language server written from scratch, because VSCodium has no
built-in Kotlin support. It runs on Node like the rest of Codepad, so users
don't need a JDK. The LSP message plumbing is Microsoft's
`vscode-languageserver`; everything that knows about Kotlin is in here.

- **`lexer.ts`**: `tokenize()` turns source into tokens. Handles nested
  comments, raw strings and nested `${}` templates. An unterminated string
  ends at its own line, so half-typed code doesn't swallow the file.
- **`parser.ts`**: `parseKotlin()` turns a file into a full syntax tree
  (`ast.ts`) and lists its syntax errors. It never throws, and reports at
  most one error per statement.
- **`completion.ts`**: `completionsAt()` lists what could be typed at an
  offset. It parses the file with a made-up name at the cursor, then goes by
  where that name lands in the tree.
- **`symbols.ts`**: describes what a file declares, without its syntax tree,
  so that a whole project fits in memory.
- **`project.ts`**: `Project` holds the symbols of every file and library,
  and finds them by package, import and inheritance.
- **`binder.ts`**: `Binder` lists every name one file uses, where each is
  looked up, and what decides the type of each variable and lambda.
- **`types.ts`**: `Types` reasons about types: what a class inherits, what
  type arguments follow from a call, and whether a value fits a parameter.
- **`fileModel.ts`**: `FileModel` works out what each name refers to and the
  type of each expression. Where it can't tell, it says so and gives
  everything with the right name.
- **`hover.ts`**: descriptions, doc comments and parameter hints.
- **`navigation.ts`**, **`imports.ts`**: definitions, references, symbol
  search and missing imports, on top of those.
- **`problems.ts`**: `problemsIn()` finds mistakes other than syntax errors,
  and the edits that would fix them.
- **`workspace.ts`**: reads the project's files and follows changes to them.
- **`declarations.ts`**: `parseDeclarations()` finds classes, functions,
  properties and so on, with class members nested. No `vscode` or LSP
  dependency; positions are source offsets.
- **`locals.ts`**: `localsInScope()` lists the variables, parameters and
  local functions visible at an offset, nearest first and minus shadowed
  names. This and `declarations.ts` predate `parser.ts` and work from tokens.
- **`tokenCursor.ts`**: reading and stepping over tokens, shared by
  `declarations.ts` and `locals.ts`.
- **`server.ts`** / **`main.ts`**: the LSP server and its entry point.

## What works

Syntax errors: missing brackets, unclosed text, unfinished declarations and
so on, updated as you type.

Other mistakes, once the syntax is right, most with a quick fix:

- names that don't exist, with the closest one that does, or that need an import
- `.` on something that may be null
- changing a `val` or a parameter
- missing, extra or misnamed arguments, except of Java's methods
- a `when` that leaves cases out, or an `if` without the `else` its value needs
- members that a class has to override
- a simple type such as `String` or `Int` where another goes
- imports and local variables that are never used, which are only faded

Completion: names in scope, members of classes, argument names, types where a
type goes, keywords that fit the place, the standard library, and Codepad's
code blocks, which the client passes in as `initializationOptions`. A name
from another package brings its import along. Nothing is offered where a new
name is being made up.

Go to definition, find references, workspace symbols, and a quick fix that
imports the name at the cursor.

Types are worked out without being written: through generic calls such as
`map` and `associate`, lambdas and their `it` or `this`, destructuring, loops,
and checks such as `is` and `!= null`. They're behind completion after a dot,
the choice between overloads, hover, and parameter hints. After a dot on
something that may be null, completion puts in `?.`.

When a type can't be told, definition offers every member with that name,
references include uses that might be the one, and hover says nothing.

Document symbols (`textDocument/documentSymbol`): the Outline view,
breadcrumbs, and "Go to Symbol in Editor".

Names in scope at the cursor (`codepad/localsInScope`, a custom request).

Codepad's own "Insert Symbol Reference" picker uses both.

## Not yet built

- Types that only follow from where a value goes, as in
  `val x: List<Int> = emptyList()`, and builders that infer them from their
  body, such as `buildList { add(1) }`.
- Rename. References that are only a guess make it unsafe for now.
- Wrong arguments to Java's methods, and classes with several constructors.
- Errors other than syntax errors in `.kts` scripts.
- Libraries other than the standard one, and Java source files.
- Semantic highlighting. Colours come from a TextMate grammar in
  [`codepad-vscode-extension`](../codepad-vscode-extension), which can only
  go by spelling: any capitalised name is coloured as a type.

## The standard library

`stdlib/` has the signatures of Kotlin's standard library and the most used
Java packages, as Kotlin files that the server reads like any others. "Go to
Definition" opens them too. They're generated, so don't edit them:

```
# With the kotlin-stdlib sources jar from Maven Central unpacked somewhere:
node scripts/kotlinStubs.mjs path/to/sources
# With a JDK. Only needed for this, never by users:
java scripts/JavaStubs.java stdlib
```

Both also list the names they leave out, such as deprecated functions, in
`stdlib/*.names.txt`, so that using one isn't reported as a mistake.

In an interface, `open` marks the members that have code of their own, and so
don't have to be overridden. In Kotlin proper that would be redundant.

Extensions of arrays such as `IntArray` are left out, as they repeat those of
`Array` several times over. Parameters of Java methods have no real names.

## Checking the other errors

`problems.ts` follows the same rule: whatever depends on something unknown,
such as a library's class, isn't reported. The way to check a change is to run
it on every file of a few published `-sources.jar`s. All of that compiles, so
anything reported other than unused names is a bug. Then misspell names in the
same files at random, or cut out branches, overrides and arguments, to see how
many are still caught.

## Checking the parser

A false error is worse than a missed one, so the parser accepts whatever the
Kotlin compiler's own parser does. When changing it, compare the two: the
2.2.21 compiler (`kotlin-compiler-embeddable` on Maven Central) reports
syntax errors as `PsiErrorElement`s, and library `-sources.jar` files make
good input, both as they are and with random tokens removed or added.
Changes should also be tried on deeply nested code, since parsing something
twice at each level takes exponential time. `lookAhead()` with
`skipModifiers()` and `skipGroup()` avoids that.

## Development

```
npm run build   # tsc -b
npm test        # build, then run the node:test suites
```
