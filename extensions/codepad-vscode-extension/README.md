# codepad (VS Code extension)

The extension that actually wires the four `@codepad/*` packages into a
running editor — everything those packages' own READMEs listed as "not yet
built" (a webview UI, the `vscode.TextEditor`/`vscode.commands` insertion
adapter, and real document access for the module reference editor) lives
here.

- **`extension.ts`** — activates on `onStartupFinished` (not lazily on first
  command) since a physically disabled user may not be able to drive the
  keyboard-driven command palette to trigger lazy activation in the first
  place; registers the commands below.
- **`developmentBuild.ts`** — warns that this isn't a release, in a notice once
  for each version and always in the status bar. `codepadDevelopmentBuild` in
  `build/product.json` turns it on, and the build turns it off for a release.
- **`keyboardPanel.ts`** — `codepad.openKeyboard` shows the Keyboard tab of the
  bottom panel, next to the terminal: a webview view with
  QWERTY/Blocks/Math/Misc/References from `@codepad/onscreen-keyboard`, with Blocks
  built from the active file's `codepad-rules` language, following it from
  file to file. Each game engine for that language that the user
  turned on gets a tab of its own, such as Unreal for C++. Shift/Caps state
  lives in the webview's own JS; clicks resolve to a normalized message
  (`insertText` / `insertSnippet` / `runCommand`) the extension host applies
  against the last-focused text editor (tracked separately, since focusing
  the webview clears `vscode.window.activeTextEditor`). Commands go to
  whatever has focus, so `runCommand` focuses that editor first.
- **`keyboardConsole.ts`** — the keyboard's Console tab, which types into the
  terminal. The bottom panel shows one tab at a time, so opening it moves the
  terminal to a tab beside the code, above the keyboard. A button puts it next
  to the keys in the panel instead, and that choice is kept. Command buttons
  come from the project's files and from what was run before, as reported by
  the shell, so passwords typed into programs aren't among them. A button only
  fills a command in; Enter runs it.
- **`keyboardProblems.ts`** — what's wrong on the line with the cursor, for
  that panel, with buttons for the quick fixes and for going to the next
  problem. Works for any language that reports problems.
- **`keyboardSuggestions.ts`** — autocomplete for that panel. VS Code opens
  its suggestion popup only for real keystrokes, not for text an extension
  inserts, so the panel asks for the same completions
  (`vscode.executeCompletionItemProvider`) and shows the best six as
  buttons. Works for any language. Places left over go to predicted words
  (`predictWords()`): the language's keywords, English in comments and strings,
  words the user typed before, the project's symbols, and after a space, what usually comes next.
  Learned words stay in the app's own storage on the user's computer, and files
  of unknown types, which may hold passwords, aren't learned from. Edits a server only
  supplies when an item is resolved (some auto-imports) aren't applied.
- **`symbolMakerPanel.ts`** — `codepad.newSymbol` opens a webview form built
  from the active language's `symbolKinds`: kind, modifiers and type are
  picked by clicking, and the name field offers
  `PredictionEngine.getSuggestions()` as you go. Insert validates the
  choices, renders them with `renderDeclaration()` and adds the result to
  the last-focused text editor as a snippet.
- **`symbolReferenceCommand.ts`** — `codepad.insertSymbolReference` lists
  what's in scope at the cursor (Kotlin only), then the open file's symbols
  from its language server (any language that has one), then wizard-created and
  collected symbols from the project's `SymbolRegistry`, and inserts the
  picked name.
- **`collectSymbolsCommand.ts`** — `codepad.collectFileSymbols` adds every
  symbol the open file declares to the project's list, so other files can
  reference them. Running it again on a file replaces what it found there
  before. `fileSymbols.ts` gets them from the language server, or from
  `scanSymbols()` for languages with none installed.
  `collectSavedSymbols()` does the same for every file that's saved.
- **`symbolsView.ts`** — the Symbols sidebar. `codepad.analyseSymbols`, or its
  button, lists every function, class and variable in the open project, to
  search and jump to. The search has letters to click, as the on-screen
  keyboard can only type into files. `projectAnalysis.ts` finds the symbols:
  it reads the languages Codepad knows itself, unless a language server for
  them answers, and asks the server for all others. What it finds also goes to
  the project's list, for Insert a name and the keyboard's suggestions.
- **`liveBrowser.ts`** — `codepad.openLiveBrowser` shows a web page from the
  project next to the code, and follows what's typed, saved or not (or only
  what's saved, with `codepad.liveBrowser.refresh`). The page is a tab of the
  editor's built-in browser, opened with its `browser` API. That API is a proposal,
  which only extensions that come with the app may use, and it may change with
  a new VS Code version: `browserTabs.d.ts` has the parts used here.
  `liveServer.ts` gives the browser the files, on this computer only. The
  address has a random name in it that every request must have, so that
  websites and other programs can't read the project, and files that start with
  a dot, such as `.env`, are never shown. Stylesheets change in place; anything
  else reloads the page. A page that freezes, which half-typed loops easily
  cause, gets a new tab.
- **`autoDeclare.ts`** — typing a keyword and a space at the start of a line,
  such as `var `, fills in the rest of the declaration with its name selected,
  on any keyboard. Typing on by hand replaces what was filled in. Turned off
  with `codepad.createSymbolsWhileTyping`.
- **`symbolRegistry.ts`** — the project's symbol list, saved in the
  workspace's own storage so it's still there after a restart.
- **`moduleReferenceCommand.ts`** — `codepad.insertModuleImport` searches
  the active language's stdlib index, then resolves a real insertion line
  from the document (`planImportInsertion()` only reasons about an
  already-extracted list of import lines; this is where that list comes
  from a real document). GDScript has nothing to import, and says so.
- **`kotlinLanguageClient.ts`** — runs
  [`@codepad/kotlin-language-server`](../codepad-kotlin-language-server) in
  its own process (bundled to `dist/kotlinServer.js`) for Kotlin files. The
  manifest also registers `.kt`/`.kts` as the `kotlin` language: VSCodium
  has no built-in Kotlin support, so without that no `kotlin.json` rule set
  would ever match an open file.
- **`themes/`** and **`CREDITS.md`** — Codepad Dark and Codepad Light, the
  app's default themes, and the page that Help > Credits opens. The themes are
  black, white and grey like the logo; colour is
  for code (keywords are purple), file icons, errors and warnings.
- **`icons/`** — the app's and the Explorer's icons, from Google's Material
  Symbols. [`build/generate-ui-icons.py`](../../build/generate-ui-icons.py)
  makes everything in it except the licence.
- **`syntaxes/kotlin.tmLanguage.json`** — Kotlin syntax highlighting, as a
  TextMate grammar so it works with every theme and before the language
  server has started. Tested in `test/` with the engine VS Code uses.
- **`syntaxes/gdscript.tmLanguage.json`** — the same for Godot's GDScript,
  which VSCodium doesn't know either. C, C++, C#, Java, Lua and Python are built in;
  the manifest only adds Roblox's `.luau` files to Lua.
- **`languagePacks.ts`** — adds what other extensions contribute for an
  engine, such as [`codepad-unreal`](../codepad-unreal), to a
  language's rule set. That extension's README explains how to make one.
- **`gameEnginesCommand.ts`** — "Choose Game Engines", from the Tools menu or
  the keyboard's "Engines..." button. All engines start off, and only the ones
  ticked here (the `codepad.gameEngines` setting) are used. Starting a new
  workspace for an engine turns it on too.
- **`ruleSets.ts`** — bundles the `codepad-rules` language files directly
  into the compiled extension via esbuild's JSON loader, so there's no
  runtime file path to resolve.

The File, Add and Tools menu entries for these commands aren't in this
manifest: VS Code has no way for an extension to add to the menu bar, so
[`03-menus.patch`](../../build/patches/user/03-menus.patch) registers them.

## Folders that aren't trusted yet

`capabilities.untrustedWorkspaces` in the manifest keeps the extension on in
Restricted Mode, which a new user's first folder may open in. Without it the
keyboard is missing, and so is the only way some people have to go on. It's
safe because the extension only reads and edits files, and never runs code
from the folder. (The live browser runs a page's scripts, but only when asked
to open it, and inside the browser like any website.) Keep it that way, or limit what runs in untrusted folders.

## How it gets into the app

[`build/bundle-extension.sh`](../../build/bundle-extension.sh) copies the
built extension into the packaged app's `resources/app/extensions/codepad`,
next to the editor's own built-in extensions. `build-codepad.sh` runs it at
the end of every build. That makes it part of the app, so it's there for
every user of the computer, in any installer or archive made from the app,
and it can't be uninstalled by accident.

The script does the same for [`codepad-unreal`](../codepad-unreal),
[`codepad-unity`](../codepad-unity) and [`codepad-godot`](../codepad-godot).

It isn't built as part of the VSCodium source tree because that tree is
reset on every build, and its gulp tasks need bundling settings for each
extension.

Builds used to install it into the profile of whoever ran the build
(`~/.codepad/extensions`). Such a copy is ignored unless its version is
higher than the built-in one's.

## Development

```
npm run build     # typecheck + esbuild bundle to dist/extension.js
npm test          # grammar tests
npm run package   # build, then vsce package -> codepad.vsix
```

Put it into the local build without rebuilding the app, and verify (the
vendored checkout lives outside this repo, see
[build/README.md](../../build/README.md) for why):

```bash
build/bundle-extension.sh "$HOME/codepad-vscodium-build/VSCode-win32-x64"
"$HOME/codepad-vscodium-build/VSCode-win32-x64/Codepad.exe" --verbose
```

Then check `%APPDATA%\Codepad\logs\<latest>\window1\exthost\exthost.log`
for `_doActivateExtension codepad.codepad` with no `[error]` lines.

**Always fully close every `Codepad.exe` process before relaunching to
check logs.** Electron's single-instance lock means a second launch while
one is still running just hands off to the existing window via IPC instead
of starting a fresh session — the new log folder it creates stays empty,
which looks like a failure but isn't one.
