import { commandKey, type KeyDefinition } from "../keyDefinition";

/** Using names that already exist, and finding where they're used. */
export const REFERENCE_ROWS: readonly (readonly KeyDefinition[])[] = [
  [
    commandKey("insertName", "Insert a name", "codepad.insertSymbolReference", undefined, 5),
    commandKey("insertImport", "Insert an import", "codepad.insertModuleImport", undefined, 5),
    commandKey("newSymbol", "New symbol", "codepad.newSymbol", undefined, 5),
  ],
  [
    commandKey("findReferences", "Find references", "references-view.findReferences", undefined, 5),
    commandKey("previousReference", "Previous one", "references-view.prev", undefined, 5),
    commandKey("nextReference", "Next one", "references-view.next", undefined, 5),
  ],
  [
    commandKey("goToDefinition", "Go to definition", "editor.action.revealDefinition", undefined, 5),
    commandKey("goBack", "Go back", "workbench.action.navigateBack", undefined, 5),
    commandKey("rememberNames", "Remember names", "codepad.collectFileSymbols", undefined, 5),
  ],
  [commandKey("analyseSymbols", "Analyse all symbols", "codepad.analyseSymbols", undefined, 5)],
];
