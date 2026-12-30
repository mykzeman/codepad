// The parts that Codepad uses of the editor's API for its built-in browser.
// It's a proposal ("browser" in enabledApiProposals), so @types/vscode doesn't
// have it, and only extensions that come with the app may use it.
import "vscode";

declare module "vscode" {
  export interface BrowserTab {
    readonly url: string;
    readonly title: string;
    close(): Thenable<void>;
  }

  export namespace window {
    export const browserTabs: readonly BrowserTab[];
    export const onDidCloseBrowserTab: Event<BrowserTab>;
    export function openBrowserTab(url: string, options?: { viewColumn?: ViewColumn; preserveFocus?: boolean }): Thenable<BrowserTab>;
  }
}
