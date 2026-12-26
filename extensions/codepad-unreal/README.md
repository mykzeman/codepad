# Codepad for Unreal Engine

Everything Codepad knows about Unreal Engine, in an extension of its own.
It comes with Codepad, and people who don't use Unreal can turn it off in the
Extensions view without losing anything else.

There's no code in it. `unreal.json` is a language pack, which the
[main extension](../codepad-vscode-extension) (`languagePacks.ts`) adds to its
C++ support:

- **`blocks`**: the keyboard's Unreal tab, shown for C++ files
- **`symbolKinds`** and **`types`**: the symbol maker's Unreal group, and
  Unreal's types for its C++ variables, functions and methods
- **`imports`**: Unreal's headers, for "Insert Module Import"
- **`starter`**: the new workspace wizard's Unreal project. It has no engine
  version, so Unreal asks for one: right-click `MyGame.uproject` and choose
  "Switch Unreal Engine version". It needs Unreal 5.1 or later and a C++
  compiler, and writes "Hello, Codepad!" on screen when played.

The manifest also opens `.uproject` and `.uplugin` files as JSON.

## Making a pack for another engine

Any extension can add one: a file in the shape of
[`language-pack.schema.json`](../codepad-rules/schema/language-pack.schema.json),
named under `contributes.codepadPacks` in its `package.json`.
`npm run validate-rules` checks the packs in this repo.
