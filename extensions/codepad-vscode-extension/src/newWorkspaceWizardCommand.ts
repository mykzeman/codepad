import * as vscode from "vscode";
import { languagePacks, ruleSetForLanguage } from "./ruleSets";

export interface StarterFile {
  readonly fileName: string;
  readonly content: string;
}

export interface Starter extends StarterFile {
  /** What the language's tools need before they can run the starter file. */
  readonly projectFiles?: readonly StarterFile[];
  /** What the wizard calls it, if not by its language's name. */
  readonly label?: string;
}

/** By language, in the order the wizard lists them. An engine's own starter, from its pack, comes after its language's. */
const STARTERS: Record<string, Starter> = {
  c: {
    fileName: "main.c",
    content: '#include <stdio.h>\n\nint main(void) {\n    printf("Hello, Codepad!\\n");\n    return 0;\n}\n',
  },
  cpp: {
    fileName: "main.cpp",
    content: '#include <iostream>\n\nint main() {\n    std::cout << "Hello, Codepad!\\n";\n    return 0;\n}\n',
  },
  csharp: {
    fileName: "Program.cs",
    content:
      'using System;\n\npublic static class Program\n{\n    public static void Main()\n    {\n        Console.WriteLine("Hello, Codepad!");\n    }\n}\n',
    projectFiles: [
      {
        fileName: "App.csproj",
        content:
          '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <RollForward>Major</RollForward>\n  </PropertyGroup>\n\n</Project>\n',
      },
    ],
  },
  gdscript: {
    fileName: "main.gd",
    content: 'extends Node\n\nfunc _ready() -> void:\n\tprint("Hello, Codepad!")\n',
    projectFiles: [
      {
        fileName: "project.godot",
        content: 'config_version=5\n\n[application]\n\nconfig/name="Codepad Game"\nrun/main_scene="res://main.tscn"\n',
      },
      {
        fileName: "main.tscn",
        content:
          '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      },
    ],
  },
  java: {
    fileName: "Main.java",
    content:
      'public class Main {\n    public static void main(String[] args) {\n        System.out.println("Hello, Codepad!");\n    }\n}\n',
  },
  kotlin: {
    fileName: "Main.kt",
    content: 'fun main() {\n    println("Hello, Codepad!")\n}\n',
  },
  lua: {
    fileName: "main.lua",
    content: 'print("Hello, Codepad!")\n',
  },
  python: {
    fileName: "main.py",
    content: 'def main():\n    print("Hello, Codepad!")\n\n\nif __name__ == "__main__":\n    main()\n',
  },
};

interface GitExtensionApi {
  init(root: vscode.Uri): Promise<unknown>;
}

interface GitExtensionExports {
  getAPI(version: 1): GitExtensionApi;
}

async function initGitRepo(folderUri: vscode.Uri): Promise<void> {
  const gitExtension = vscode.extensions.getExtension<GitExtensionExports>("vscode.git");
  if (!gitExtension) {
    void vscode.window.showWarningMessage("Codepad: the built-in Git extension isn't available, skipping git init.");
    return;
  }
  const exports = gitExtension.isActive ? gitExtension.exports : await gitExtension.activate();
  await exports.getAPI(1).init(folderUri);
}

/** The chosen folder may already hold a project, whose files must survive. */
async function writeIfMissing(uri: vscode.Uri, content: string): Promise<void> {
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
  }
}

/**
 * Replaces the welcome page's "Connect to..." remote-workspace entry.
 * Click-only, no typed paths: language from a QuickPick, folder from the
 * native OS folder picker (which has its own point-and-click "New Folder"
 * affordance), starter file written and the folder opened as the new
 * workspace. `initGit` runs `git init` (via the built-in Git extension's
 * API) before opening, since opening the folder reloads the window and
 * nothing queued after that call is guaranteed to run.
 */
async function runNewWorkspaceWizard(options: { initGit: boolean }): Promise<void> {
  const languagePick = await vscode.window.showQuickPick(
    Object.entries(STARTERS).flatMap(([id, starter]) => [
      { label: ruleSetForLanguage(id)?.displayName ?? id, starter },
      ...languagePacks().flatMap((pack) =>
        pack.languageId === id && pack.starter ? [{ label: pack.starter.label ?? pack.displayName, starter: pack.starter }] : [],
      ),
    ]),
    { placeHolder: "Language for the new workspace" },
  );
  if (!languagePick) {
    return;
  }

  const folderUris = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: "Use as new workspace folder",
    title: "Choose or create a folder for the new workspace",
  });
  if (!folderUris || folderUris.length === 0) {
    return;
  }
  const folderUri = folderUris[0];

  const starter = languagePick.starter;
  for (const file of [starter, ...(starter.projectFiles ?? [])]) {
    await writeIfMissing(vscode.Uri.joinPath(folderUri, file.fileName), file.content);
  }

  if (options.initGit) {
    await initGitRepo(folderUri);
  }

  await vscode.commands.executeCommand("vscode.openFolder", folderUri, { forceNewWindow: false });
}

export async function newWorkspaceWizardCommand(): Promise<void> {
  await runNewWorkspaceWizard({ initGit: false });
}

export async function newWorkspaceWithGitAndWizardCommand(): Promise<void> {
  await runNewWorkspaceWizard({ initGit: true });
}
