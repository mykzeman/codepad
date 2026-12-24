# @codepad/kotlin-language-server

A Kotlin language server written from scratch, because VSCodium has no
built-in Kotlin support. It runs on Node like the rest of Codepad, so users
don't need a JDK. The LSP message plumbing is Microsoft's
`vscode-languageserver`; everything that knows about Kotlin is in here.

- **`lexer.ts`**: `tokenize()` turns source into tokens. Handles nested
  comments, raw strings and nested `${}` templates. An unterminated string
  ends at its own line, so half-typed code doesn't swallow the file.
- **`declarations.ts`**: `parseDeclarations()` finds classes, functions,
  properties and so on, with class members nested. No `vscode` or LSP
  dependency; positions are source offsets.
- **`server.ts`** / **`main.ts`**: the LSP server and its entry point.

## What works

Document symbols (`textDocument/documentSymbol`): the Outline view,
breadcrumbs, and "Go to Symbol in Editor".

## Not yet built

- Locals and parameters: function bodies are skipped.
- Anything across files: workspace symbols, go to definition, references.
- Syntax errors, types, completion, hover.
- Syntax highlighting (a grammar or semantic tokens).
- Feeding these symbols into Codepad's own "Insert Symbol Reference" picker,
  which still only knows symbols its wizard created.

## Development

```
npm run build   # tsc -b
npm test        # build, then run the node:test suites
```
