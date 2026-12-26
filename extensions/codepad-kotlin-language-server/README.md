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
- **`fileModel.ts`**: `FileModel` lists every name one file uses and works
  out what each refers to. Where it can't tell, it says so and gives
  everything with the right name.
- **`navigation.ts`**, **`imports.ts`**: definitions, references, symbol
  search and missing imports, on top of those.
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

Completion: names in scope, members of classes, argument names, types where a
type goes, keywords that fit the place, the standard library, and Codepad's
code blocks, which the client passes in as `initializationOptions`. A name
from another package brings its import along. Nothing is offered where a new
name is being made up.

Go to definition, find references, workspace symbols, and a quick fix that
imports the name at the cursor. Members after a dot are found when the type
is written out or can be told from a constructor or function call. When it
can't, definition offers every member with that name, and references include
uses that might be the one.

Document symbols (`textDocument/documentSymbol`): the Outline view,
breadcrumbs, and "Go to Symbol in Editor".

Names in scope at the cursor (`codepad/localsInScope`, a custom request).

Codepad's own "Insert Symbol Reference" picker uses both.

## Not yet built

- Generic types, so nothing is known about `it`, the elements of a list, or
  a variable after an `is` check.
- Rename. References that are only a guess make it unsafe for now.
- Hover, and errors that aren't about syntax, such as an unknown name.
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

Extensions of arrays such as `IntArray` are left out, as they repeat those of
`Array` several times over. Parameters of Java methods have no real names.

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
