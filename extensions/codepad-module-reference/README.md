# @codepad/module-reference

Stdlib browsing and import-statement insertion planning for the module
reference editor, driven entirely by `codepad-rules` — no per-language
lookup logic.

- **`stdlibIndex.ts`** — `searchStdlib()` filters a language's stdlib index
  (from `imports.stdlib` in its rule set) by path, label, or description, so
  e.g. searching "printf" finds C's `stdio.h` even though "printf" only
  appears in its description.
- **`importStatement.ts`** — `buildImportStatement()` renders the real
  syntax (`#include <stdio.h>`, `import java.util.List;`, `import
  kotlin.collections.List`) from a path and the rule set's
  `statementTemplate`. `parseImportPath()` reverses that, so an existing
  line in the file can be checked against a path without re-parsing the
  language properly. `planImportInsertion()` combines both to decide
  whether a path needs a new statement and, if so, where it goes relative
  to the other import lines already in the file.

## Scope

Per the plan, this phase is stdlib browsing first — done here. Project-
dependency parsing (reading `pom.xml`/`build.gradle(.kts)` for Java/Kotlin,
`vcpkg.json`/`conanfile.txt` for C, so the browsable list reflects what's
actually installed, not just the stdlib) is a later addition to this same
package.

`planImportInsertion()` only reasons about the list of *existing import
lines* the caller passes in, returning an index within that list.
`importInsertLine()` picks the actual line from the whole file's lines: after
the existing imports but not inside an `#if` block, or in a file without any,
below what has to come first (a Java package, C++'s `#pragma once`, C#'s
`#define`, Python's docstring). In an Unreal header it's always above the `.generated.h` include,
which has to stay last.

## Development

```
npm run build   # tsc -b
npm test        # build, then run the node:test suites
```
