import * as vscode from "vscode";
import { enginesOf } from "./languagePacks";
import { availableLanguagePacks, chooseEngines, chosenEngines, ruleSetForLanguage } from "./ruleSets";

/** Lets the user tick the game engines they use. Only those get a keyboard tab and show up in the symbol maker. */
export async function chooseGameEnginesCommand(): Promise<void> {
  const chosen = chosenEngines();
  const engines = enginesOf(availableLanguagePacks());
  const picks = await vscode.window.showQuickPick(
    engines.map(({ name, languageIds }) => ({
      label: name,
      description: languageIds.map((id) => ruleSetForLanguage(id)?.displayName ?? id).join(", "),
      picked: chosen.includes(name),
    })),
    { canPickMany: true, title: "Game Engines", placeHolder: "Tick the engines you use, then choose OK" },
  );
  if (picks) {
    // An engine whose extension is turned off isn't listed, so keep the choice made for it.
    const unlisted = chosen.filter((name) => !engines.some((engine) => engine.name === name));
    await chooseEngines([...unlisted, ...picks.map(({ label }) => label)]);
  }
}
