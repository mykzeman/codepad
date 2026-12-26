import * as vscode from "vscode";

const MAX_FIXES = 2;
const REFRESH_DELAY_MS = 150;

/** What the webview shows. `batch` says which list a clicked fix came from. */
export interface ProblemReport {
  readonly batch: number;
  /** What's wrong on the line with the cursor, if anything is. */
  readonly message?: string;
  readonly fixes: readonly string[];
  /** How many problems the file has. */
  readonly count: number;
}

interface Offer {
  readonly document: vscode.TextDocument;
  readonly version: number;
  readonly fixes: readonly vscode.CodeAction[];
}

/**
 * What's wrong where the cursor is, for the on-screen keyboard. VS Code shows
 * that when pointing at the squiggle or pressing keys that the on-screen
 * keyboard doesn't have.
 */
export class KeyboardProblems implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  private timer: NodeJS.Timeout | undefined;
  private batch = 0;
  private offer: Offer | undefined;

  constructor(
    private readonly targetEditor: () => vscode.TextEditor | undefined,
    private readonly show: (report: ProblemReport) => void,
  ) {
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshSoon()),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
        if (textEditor === this.targetEditor()) {
          this.refreshSoon();
        }
      }),
      vscode.languages.onDidChangeDiagnostics(({ uris }) => {
        const uri = this.targetEditor()?.document.uri.toString();
        if (uris.some((u) => u.toString() === uri)) {
          this.refreshSoon();
        }
      }),
      vscode.workspace.onDidCloseTextDocument(() => this.refreshSoon()),
    ];
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.batch++; // Drops a request still under way.
    vscode.Disposable.from(...this.subscriptions).dispose();
  }

  refreshSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  private async refresh(): Promise<void> {
    const batch = ++this.batch;
    this.offer = undefined;
    const editor = this.targetEditor();
    if (!editor || editor.document.isClosed) {
      this.show({ batch, fixes: [], count: 0 });
      return;
    }
    const { document } = editor;
    const { version } = document;
    const problems = problemsIn(document);
    const problem = problemAt(problems, editor.selection.active);
    const fixes = problem ? await findFixes(document, problem) : [];
    if (batch !== this.batch) {
      return; // The cursor has moved on since.
    }
    this.offer = { document, version, fixes };
    this.show({ batch, message: problem?.message, fixes: fixes.map((f) => f.title), count: problems.length });
  }

  async fix(batch: number, index: number): Promise<void> {
    const { offer } = this;
    const action = offer?.fixes[index];
    if (!offer || !action || batch !== this.batch || offer.document.isClosed || offer.document.version !== offer.version) {
      this.refreshSoon(); // The text changed under the button, so the fix may no longer fit.
      return;
    }
    this.offer = undefined; // A second click must not do it twice.
    if (action.edit) {
      await vscode.workspace.applyEdit(action.edit);
    }
    if (action.command) {
      await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments ?? []));
    }
  }

  /** Moves the cursor to the next problem in the file, going round at the end. */
  goToNext(): void {
    const editor = this.targetEditor();
    if (!editor || editor.document.isClosed) {
      return;
    }
    const { active } = editor.selection;
    const problems = problemsIn(editor.document);
    const next = problems.find((p) => p.range.start.isAfter(active)) ?? problems[0];
    if (next) {
      const { start } = next.range;
      editor.selection = new vscode.Selection(start, start);
      editor.revealRange(next.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }
}

/** Errors and warnings from the top down, without mere hints. */
function problemsIn(document: vscode.TextDocument): vscode.Diagnostic[] {
  return vscode.languages
    .getDiagnostics(document.uri)
    .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
    .sort((a, b) => a.range.start.compareTo(b.range.start));
}

/** The one at the cursor, or else the worst on its line. */
function problemAt(problems: readonly vscode.Diagnostic[], position: vscode.Position): vscode.Diagnostic | undefined {
  const onLine = problems.filter(({ range }) => range.start.line <= position.line && range.end.line >= position.line);
  const rank = ({ range, severity }: vscode.Diagnostic) => (range.contains(position) ? 0 : 10) + severity;
  return onLine.sort((a, b) => rank(a) - rank(b))[0];
}

async function findFixes(document: vscode.TextDocument, { range }: vscode.Diagnostic): Promise<vscode.CodeAction[]> {
  try {
    const found = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[] | undefined>(
      "vscode.executeCodeActionProvider",
      document.uri,
      range,
      vscode.CodeActionKind.QuickFix.value,
      MAX_FIXES * 2,
    );
    const actions = (found ?? []).filter((a): a is vscode.CodeAction => typeof a.command !== "string");
    const usable = actions.filter((a) => !a.disabled && (a.edit ?? a.command));
    return usable.sort((a, b) => Number(b.isPreferred ?? false) - Number(a.isPreferred ?? false)).slice(0, MAX_FIXES);
  } catch (error) {
    // The message is worth showing without them.
    console.error("Codepad: reading quick fixes failed", error);
    return [];
  }
}
