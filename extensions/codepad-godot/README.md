# Codepad for Godot

Everything Codepad knows about Godot 4, in an extension of its own. It comes
with Codepad but stays out of the way until someone ticks Godot under
Tools > Game Engines, or on the keyboard with "Engines..." in a GDScript or C#
file.

There's no code in it, only two language packs that are turned on together:

- **`gdscript.json`**: the keyboard's Godot tab for GDScript, node types and
  script headers for the symbol maker, and the new workspace wizard's Godot
  project, which opens in Godot as it is and prints "Hello, Codepad!"
- **`csharp.json`**: the same tab for C#, the symbol maker's exported values and
  signals, and Godot's namespaces. It has no starter, since a C# project has to
  name the exact Godot version: Godot makes one with
  Project > Tools > C# > Create C# solution.

GDScript itself (its colours, `if`, `func` and so on) is part of Codepad's
[main extension](../codepad-vscode-extension) and works without this.

The manifest also opens Godot's project, scene and resource files as INI.

[`codepad-unreal`](../codepad-unreal) explains how to make a pack.
