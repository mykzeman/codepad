# Codepad for Unity

Everything Codepad knows about Unity, in an extension of its own. It comes with
Codepad but stays out of the way until someone ticks Unity under
Tools > Game Engines, or on the keyboard with "Engines..." in a C# file.

There's no code in it. `unity.json` is a language pack for C#:

- **`blocks`**: the keyboard's Unity tab. "Key pressed" needs Unity's Input
  System package, which new projects have.
- **`symbolKinds`** and **`types`**: the symbol maker's Unity group, and Unity's
  types for its C# variables, fields, properties and methods
- **`imports`**: Unity's namespaces, for "Insert Module Import"
- **`starter`**: the new workspace wizard's Unity project. In Unity Hub, choose
  Add > Add project from disk. If its Unity version isn't installed, the Hub
  asks which one to use. Playing any scene writes "Hello, Codepad!" to the
  Console.

The manifest also opens Unity's scenes, prefabs, assets and `.meta` files as
YAML, and its `.asmdef`, `.asmref` and `.inputactions` files as JSON.

[`codepad-unreal`](../codepad-unreal) explains how to make a pack.
