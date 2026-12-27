import * as vscode from "vscode";
import {
  ConsoleLine,
  controlCharacter,
  projectCommands,
  rememberCommand,
  suggestCommands,
} from "@codepad/onscreen-keyboard";

const MAX_COMMANDS = 6;
const POSITION_KEY = "codepad.console.terminalPosition";

type TerminalPosition = "above" | "beside";

/** What the webview shows. `batch` says which list a clicked button came from. */
export interface ConsoleState {
  readonly terminal: string | undefined;
  readonly position: TerminalPosition;
  readonly batch: number;
  readonly commands: readonly string[];
}

export interface ConsoleMessage {
  readonly type: "consoleOpen" | "consoleText" | "consoleCommand" | "consoleAccept" | "consoleNew" | "consoleMove";
  readonly text?: string;
  readonly ctrl?: boolean;
  readonly commandId?: string;
  readonly batch?: number;
  readonly index?: number;
}

/**
 * Types into the terminal from the on-screen keyboard. The bottom panel shows
 * one tab at a time, so the terminal has to be moved to be seen while typing:
 * either above the keyboard, as a tab beside the code, or into the keyboard's
 * half of the panel.
 */
export class KeyboardConsole implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  /** Tracked separately from activeTerminal, which moving a terminal clears. */
  private terminal = vscode.window.activeTerminal;
  private readonly lines = new WeakMap<vscode.Terminal, ConsoleLine>();
  /** Terminals with a program running, which gets what is typed instead of the shell. */
  private readonly busy = new Set<vscode.Terminal>();
  private recent: readonly string[] = [];
  private project: readonly string[] = [];
  private batch = 0;
  private offered: readonly string[] = [];

  constructor(
    private readonly targetEditor: () => vscode.TextEditor | undefined,
    private readonly memento: vscode.Memento,
    private readonly show: (state: ConsoleState) => void,
    private readonly showKeyboard: () => void,
  ) {
    this.subscriptions = [
      vscode.window.onDidChangeActiveTerminal((terminal) => {
        this.terminal = terminal ?? this.terminal;
        this.refresh();
      }),
      vscode.window.onDidCloseTerminal((terminal) => {
        this.busy.delete(terminal);
        if (terminal === this.terminal) {
          this.terminal = vscode.window.activeTerminal ?? vscode.window.terminals.at(-1);
        }
        this.refresh();
      }),
      // Only the shell knows what was run. Going by the keys would remember passwords too.
      vscode.window.onDidStartTerminalShellExecution(({ terminal, execution }) => {
        this.busy.add(terminal);
        this.recent = rememberCommand(this.recent, execution.commandLine.value);
        this.refresh();
      }),
      vscode.window.onDidEndTerminalShellExecution(({ terminal }) => {
        this.busy.delete(terminal);
        this.lineOf(terminal).reset();
        void this.readProject().then(() => this.refresh());
      }),
    ];
  }

  dispose(): void {
    vscode.Disposable.from(...this.subscriptions).dispose();
  }

  async handle(message: ConsoleMessage): Promise<void> {
    switch (message.type) {
      case "consoleOpen":
        await this.readProject();
        await this.showTerminal(this.terminal ?? this.createTerminal());
        break;
      case "consoleNew":
        await this.showTerminal(this.createTerminal());
        break;
      case "consoleMove":
        await this.move();
        break;
      case "consoleText":
        if (message.text) {
          this.type(message.ctrl ? controlCharacter(message.text) : message.text);
        }
        break;
      case "consoleAccept": {
        const command = message.batch === this.batch ? this.offered[message.index ?? -1] : undefined;
        const typed = this.currentLine();
        if (command !== undefined && typed !== undefined) {
          this.type(command.slice(typed.length));
        }
        break;
      }
      case "consoleCommand":
        if (message.commandId && this.terminal) {
          await this.activate(this.terminal);
          await vscode.commands.executeCommand(message.commandId);
        }
        break;
    }
    this.refresh();
  }

  private type(text: string): void {
    const { terminal } = this;
    if (!terminal) {
      return; // Closed since. The keyboard says so, and has a button for a new one.
    }
    terminal.sendText(text, false);
    this.lineOf(terminal).type(text);
  }

  private lineOf(terminal: vscode.Terminal): ConsoleLine {
    let line = this.lines.get(terminal);
    if (!line) {
      line = new ConsoleLine();
      this.lines.set(terminal, line);
    }
    return line;
  }

  private currentLine(): string | undefined {
    const { terminal } = this;
    return terminal && !this.busy.has(terminal) ? this.lineOf(terminal).current : undefined;
  }

  /** For a view that has just started, which may already be on the Console tab. */
  async start(): Promise<void> {
    await this.readProject();
    this.refresh();
  }

  private refresh(): void {
    this.offered = suggestCommands(this.currentLine(), this.recent, this.project, MAX_COMMANDS);
    this.show({
      terminal: this.terminal?.name,
      position: this.position(),
      batch: ++this.batch,
      commands: this.offered,
    });
  }

  private position(): TerminalPosition {
    return this.memento.get<TerminalPosition>(POSITION_KEY, "above");
  }

  private async move(): Promise<void> {
    const position = this.position() === "above" ? "beside" : "above";
    await this.memento.update(POSITION_KEY, position);
    const terminal = this.terminal ?? this.createTerminal();
    // Only the editor's own command can put a view somewhere else. It remembers where, too. The terminal's view
    // makes a new terminal whenever it's shown without one, so the terminal has to be in the panel while it moves.
    if (position === "beside") {
      await this.showTerminal(terminal);
      // They get a tab of their own: in one that either has been in, the other would get the least room there is.
      // That tab only shows while they're in it.
      await moveViews(["codepad.keyboard", "terminal"], "workbench.view.extension.codepadConsole");
    } else {
      await moveViews(["terminal"], "terminal");
      await moveViews(["codepad.keyboard"], "workbench.view.extension.codepadKeyboard");
      await this.showTerminal(terminal);
    }
  }

  /** Commands for terminals act on the active one, so it has to be that first. */
  private async activate(terminal: vscode.Terminal): Promise<void> {
    if (vscode.window.activeTerminal !== terminal) {
      terminal.show();
      await untilActive(terminal);
    }
  }

  private createTerminal(): vscode.Terminal {
    if (this.position() === "beside") {
      return vscode.window.createTerminal();
    }
    const groups = vscode.window.tabGroups.all;
    const terminals = groups.find(({ tabs }) => tabs.some(isTerminalTab));
    const hasCode = groups.some(({ tabs }) => tabs.length > 0);
    return vscode.window.createTerminal({
      location: {
        viewColumn: terminals?.viewColumn ?? (hasCode ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active),
      },
    });
  }

  private async showTerminal(terminal: vscode.Terminal): Promise<void> {
    this.terminal = terminal;
    await this.activate(terminal);
    if (this.position() === "beside") {
      await vscode.commands.executeCommand("workbench.action.terminal.moveToTerminalPanel");
    } else {
      const before = terminalTabCount();
      await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
      if (terminalTabCount() > before) {
        await vscode.commands.executeCommand("workbench.action.moveEditorToRightGroup");
      }
      terminal.show(); // In case its tab is behind another.
    }
    // The bottom panel may have switched to the terminal, or closed when the last one left it.
    this.showKeyboard();
  }

  private async readProject(): Promise<void> {
    const editor = this.targetEditor();
    const folder =
      (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      this.project = [];
      return;
    }
    const topLevel = await vscode.workspace.fs.readDirectory(folder.uri).then(
      (entries) => entries.map(([name]) => name),
      (): string[] => [],
    );
    this.project = projectCommands({
      topLevel,
      npmScripts: topLevel.includes("package.json") ? await readNpmScripts(folder.uri) : [],
      openFile:
        editor && vscode.workspace.getWorkspaceFolder(editor.document.uri) === folder
          ? vscode.workspace.asRelativePath(editor.document.uri, false)
          : undefined,
      isWindows: process.platform === "win32",
    });
  }
}

function terminalTabCount(): number {
  return vscode.window.tabGroups.all.flatMap(({ tabs }) => tabs).filter(isTerminalTab).length;
}

async function moveViews(viewIds: readonly string[], destinationId: string): Promise<void> {
  await vscode.commands.executeCommand("vscode.moveViews", { viewIds, destinationId });
}

function isTerminalTab({ input }: vscode.Tab): boolean {
  return input instanceof vscode.TabInputTerminal;
}

function untilActive(terminal: vscode.Terminal): Promise<void> {
  return new Promise((resolve) => {
    if (vscode.window.activeTerminal === terminal) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    };
    const listener = vscode.window.onDidChangeActiveTerminal((active) => active === terminal && done());
    const timer = setTimeout(done, 3000);
  });
}

async function readNpmScripts(folder: vscode.Uri): Promise<string[]> {
  try {
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, "package.json"));
    const { scripts } = JSON.parse(new TextDecoder().decode(bytes)) as { scripts?: Record<string, string> };
    return Object.keys(scripts ?? {});
  } catch {
    return []; // Half-edited, most likely. The other commands still help.
  }
}
