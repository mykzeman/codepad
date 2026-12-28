# @codepad/symbol-maker

The "create a variable/function/class without typing, reference it later
without retyping" feature, split into five pieces:

- **`wizard.ts`** — `wizardSteps()` derives the click-only step order (one
  per modifier group, then a type step if the kind has any, then naming)
  straight from a `codepad-rules` symbol kind — no per-language wizard
  logic. `validateSelections()` checks a completed set of choices before
  rendering: single-select modifier groups must have exactly one choice
  (even a "(default)" one with empty substituted text), multiple-select
  groups may have zero, a type is required whenever the kind lists any, and
  a name is always required.
- **`template.ts`** — `renderDeclaration()` substitutes the wizard's
  selections into the symbol kind's template. It doubles as a check on the
  rule file itself: if the template references a placeholder that doesn't
  match a modifier group id, `type`, or `name`, rendering throws instead of
  silently leaving literal `{...}` text in the inserted declaration.
- **`registry.ts`** — `SymbolRegistry`, the per-project store of created
  symbols, searchable by language/kind/scope/name-substring, most recent
  first. This is the hand-rolled fallback the plan calls out, for
  languages without a language server and symbols the server doesn't report.
  `collectFile()` records everything found in a file, replacing what was
  collected from it before.
- **`scan.ts`** — `scanSymbols()` finds what a C, C++, C#, Java, GDScript,
  Lua or Python file declares when there's no language server to ask. It skips function
  bodies, so locals and parameters aren't listed. `scanGdscript.ts`,
  `scanLua.ts` and `scanPython.ts` hold the languages that don't use braces.
- **`projectSymbols.ts`** — the list of every symbol in the project:
  `listProjectSymbols()` flattens what was found in a file,
  `searchProjectSymbols()` searches the result, and `locateName()` finds a
  symbol again in a file that was edited since.
- **`autoDeclare.ts`** — `declarationFor()` says what to fill in after a
  keyword such as `var `, from the rule set's `autoDeclare`, and
  `filledInToRemove()` how much of that to take away again as the user types
  it themselves.
- **`references.ts`** — `referenceCandidates()` builds the list the
  reference picker shows: names in scope at the cursor, then the open
  file's language server symbols, then registry entries they don't cover.

Naming itself isn't implemented in this package — per the plan, it reuses
[`@codepad/onscreen-keyboard`](../codepad-onscreen-keyboard)'s
`PredictionEngine` so the "name" wizard step never requires free typing.

## Where the rest is

The wizard and picker UI live in
[`codepad-vscode-extension`](../codepad-vscode-extension).

## Development

```
npm run build   # tsc -b
npm test        # build, then run the node:test suites
```
