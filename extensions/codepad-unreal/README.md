# Codepad for Unreal Engine

Everything Codepad knows about Unreal Engine, in an extension of its own.
It comes with Codepad but stays out of the way until someone ticks Unreal under
Tools > Game Engines, or on the keyboard with "Engines..." in a C++ file.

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

[`codepad-unity`](../codepad-unity) and [`codepad-godot`](../codepad-godot) are
made the same way.

Any extension can add one: a file in the shape of
[`language-pack.schema.json`](../codepad-rules/schema/language-pack.schema.json),
named under `contributes.codepadPacks` in its `package.json`.
Packs with the same `displayName` are one engine, for engines with more than one
language. `npm run validate-rules` checks the packs in this repo.
