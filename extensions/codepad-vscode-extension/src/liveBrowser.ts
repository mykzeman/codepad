import { dirname } from "node:path";
import * as vscode from "vscode";
import { keyOf, LiveServer, type LiveAddress } from "./liveServer";

const SAVED_ADDRESSES = "codepad.liveBrowser.addresses";
const TYPING_PAUSE_MS = 250;
const HTML_FILES = "**/*.{html,htm}";

/**
 * The live browser: a web page from the project in a browser tab next to the
 * code, which follows what's typed. The editor's own browser shows it, and a
 * small server for each project folder gives it the files.
 */
class LiveBrowser implements vscode.Disposable {
  private readonly servers = new Map<string, LiveServer>();
  private readonly watchers = new Map<string, vscode.Disposable>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(private readonly storage: vscode.Memento) {
    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (refreshesWhileTyping()) {
          this.fileChanged(document.uri);
        }
      }),
      vscode.workspace.onDidSaveTextDocument(({ uri }) => this.fileChanged(uri)),
      // Its unsaved changes may have been thrown away.
      vscode.workspace.onDidCloseTextDocument(({ uri }) => this.fileChanged(uri)),
      vscode.window.onDidCloseBrowserTab(() => this.stopUnused()),
    );
  }

  async open(target?: vscode.Uri): Promise<void> {
    const page = target?.scheme === "file" ? target : await choosePage();
    if (!page) {
      return;
    }
    const server = await this.serverFor(page.fsPath);
    await showPage(server, server.urlFor(page.fsPath));
  }

  /** Pages from before a restart are still open, but nothing answers them until their server is back. */
  async restore(): Promise<void> {
    for (const [root, address] of Object.entries(this.savedAddresses())) {
      const oldOrigin = `http://${address.host}:${address.port}`;
      const tab = tabsAt(oldOrigin)[0];
      if (tab) {
        const server = await this.startServer(root, address);
        await showPage(server, server.origin + tab.url.slice(oldOrigin.length), oldOrigin);
      }
    }
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.pending.forEach((timer) => clearTimeout(timer));
    [...this.servers.keys()].forEach((root) => this.stopServer(root));
  }

  private savedAddresses(): Record<string, LiveAddress> {
    return this.storage.get<Record<string, LiveAddress>>(SAVED_ADDRESSES, {});
  }

  private async serverFor(path: string): Promise<LiveServer> {
    const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))?.uri.fsPath ?? dirname(path);
    return this.servers.get(root) ?? this.startServer(root, this.savedAddresses()[root]);
  }

  private async startServer(root: string, address?: LiveAddress): Promise<LiveServer> {
    const server = new LiveServer(root, openTextOf, () => void replaceTabs(server), address?.host);
    await server.start(address?.port);
    this.servers.set(root, server);
    this.watchers.set(root, this.watch(root));
    await this.storage.update(SAVED_ADDRESSES, { ...this.savedAddresses(), [root]: server.address });
    return server;
  }

  private stopServer(root: string): void {
    this.servers.get(root)?.dispose();
    this.servers.delete(root);
    this.watchers.get(root)?.dispose();
    this.watchers.delete(root);
  }

  private stopUnused(): void {
    for (const [root, server] of this.servers) {
      if (tabsAt(server.origin).length === 0) {
        this.stopServer(root);
      }
    }
  }

  /** Changes made by other programs, and to files that can't be edited here, such as pictures. */
  private watch(root: string): vscode.Disposable {
    const folder = vscode.Uri.file(root);
    // A page that isn't in a project may be in a huge folder, such as Downloads.
    const pattern = vscode.workspace.getWorkspaceFolder(folder) ? "**/*" : "*";
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
    const onChange = (uri: vscode.Uri) => this.fileChanged(uri);
    return vscode.Disposable.from(watcher, watcher.onDidChange(onChange), watcher.onDidCreate(onChange), watcher.onDidDelete(onChange));
  }

  private fileChanged(uri: vscode.Uri): void {
    if (uri.scheme !== "file") {
      return;
    }
    const path = uri.fsPath;
    const servers = [...this.servers.values()].filter((server) => server.contains(path));
    if (servers.length === 0) {
      return;
    }
    clearTimeout(this.pending.get(path));
    this.pending.set(
      path,
      setTimeout(() => {
        this.pending.delete(path);
        servers.forEach((server) => void server.fileChanged(path));
      }, TYPING_PAUSE_MS),
    );
  }
}

function refreshesWhileTyping(): boolean {
  return vscode.workspace.getConfiguration("codepad").get("liveBrowser.refresh") !== "onSave";
}

function openTextOf(path: string): string | undefined {
  const key = keyOf(vscode.Uri.file(path).fsPath);
  const document = vscode.workspace.textDocuments.find(({ uri }) => uri.scheme === "file" && keyOf(uri.fsPath) === key);
  return document && (!document.isDirty || refreshesWhileTyping()) ? document.getText() : undefined;
}

function tabsAt(origin: string): vscode.BrowserTab[] {
  return vscode.window.browserTabs.filter(({ url }) => url.startsWith(`${origin}/`));
}

/** Shows a page in the tab that has one from the same place, or in a new one beside the code. The code keeps the focus. */
async function showPage(server: LiveServer, url: string, tabOrigin = server.origin): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (tabsAt(tabOrigin).length === 0) {
    await vscode.window.openBrowserTab(url, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
    return;
  }
  await vscode.commands.executeCommand("workbench.action.browser.open", { url, reuseUrlFilter: `${tabOrigin}/**` });
  if (editor) {
    await vscode.window.showTextDocument(editor.document, editor.viewColumn);
  }
}

/** A frozen page can't be reloaded, so it gets a new tab in the same place. */
async function replaceTabs(server: LiveServer): Promise<void> {
  for (const tab of tabsAt(server.origin)) {
    const group = vscode.window.tabGroups.all.find(({ tabs }) => tabs.some(({ label }) => label === tab.title));
    await vscode.window.openBrowserTab(tab.url, { viewColumn: group?.viewColumn ?? vscode.ViewColumn.Beside, preserveFocus: true });
    await tab.close();
  }
}

/** The page being edited, or else one from the project. */
async function choosePage(): Promise<vscode.Uri | undefined> {
  const document = vscode.window.activeTextEditor?.document;
  if (document?.languageId === "html") {
    if (document.uri.scheme === "file") {
      return document.uri;
    }
    if (document.isUntitled) {
      // Its links to other files only work once it has a place.
      const saved = await vscode.workspace.save(document.uri);
      return saved?.scheme === "file" ? saved : undefined;
    }
  }
  const pages = await vscode.workspace.findFiles(HTML_FILES, "**/node_modules/**");
  if (pages.length === 0) {
    void vscode.window.showInformationMessage("Codepad: There is no web page here yet. Open or make a file that ends in .html, then try again.");
    return undefined;
  }
  if (pages.length === 1) {
    return pages[0];
  }
  const items = pages
    .map((uri) => ({ label: vscode.workspace.asRelativePath(uri), uri }))
    .sort((a, b) => a.label.split("/").length - b.label.split("/").length || a.label.localeCompare(b.label));
  const pick = await vscode.window.showQuickPick(items, { title: "Live Browser", placeHolder: "Pick the page to show" });
  return pick?.uri;
}

export function registerLiveBrowser(context: vscode.ExtensionContext): void {
  const browser = new LiveBrowser(context.workspaceState);
  context.subscriptions.push(
    browser,
    vscode.commands.registerCommand("codepad.openLiveBrowser", (uri?: vscode.Uri) => browser.open(uri)),
  );
  browser.restore().catch((error: unknown) => console.error("Codepad: the live browser couldn't come back", error));
}
