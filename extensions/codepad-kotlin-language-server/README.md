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

Document symbols (`textDocument/documentSymbol`): the Outline view,
breadcrumbs, and "Go to Symbol in Editor".

Names in scope at the cursor (`codepad/localsInScope`, a custom request).

Codepad's own "Insert Symbol Reference" picker uses both.

## Not yet built

- The implicit lambda parameter `it`, which depends on types.
- Anything across files: workspace symbols, go to definition, references.
- Types, completion, hover, and errors that aren't about syntax, such as an
  unknown name.
- Semantic highlighting. Colours come from a TextMate grammar in
  [`codepad-vscode-extension`](../codepad-vscode-extension), which can only
  go by spelling: any capitalised name is coloured as a type.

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
