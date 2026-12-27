import { blankKey, commandKey, ctrlKey, sequenceKey, type KeyDefinition } from "../keyDefinition";
import { QWERTY_ROWS } from "./qwerty";

/** What a terminal expects from the keys that are editor commands on the QWERTY tab. */
const TERMINAL_TEXT: Readonly<Record<string, string>> = {
  backspace: "\x7f",
  tab: "\t",
  enter: "\r",
};

/** QWERTY for typing in the terminal: the same keys in the same places, except for the bottom row. */
export const CONSOLE_ROWS: readonly (readonly KeyDefinition[])[] = [
  ...QWERTY_ROWS.slice(0, -1).map((row) =>
    row.map((key) => (key.kind === "command" ? sequenceKey(key.id, key.label, TERMINAL_TEXT[key.id], key.width) : key)),
  ),
  [
    ctrlKey("ctrl", "Ctrl", 2),
    sequenceKey("space", " ", " ", 10),
    commandKey("clear", "Clear", "workbench.action.terminal.clear", undefined, 3),
  ],
];

export const CONSOLE_NAV_ROWS: readonly (readonly KeyDefinition[])[] = [
  [sequenceKey("stop", "Stop", "\x03", 3), sequenceKey("escape", "Esc", "\x1b", 3)],
  [sequenceKey("home", "Home", "\x1b[H", 3), sequenceKey("end", "End", "\x1b[F", 3)],
  [sequenceKey("delete", "Delete", "\x1b[3~", 3), commandKey("paste", "Paste", "workbench.action.terminal.paste", undefined, 3)],
  [blankKey("arrowGapUp1", 2), sequenceKey("arrowUp", "↑", "\x1b[A", 2), blankKey("arrowGapUp2", 2)],
  [
    sequenceKey("arrowLeft", "←", "\x1b[D", 2),
    sequenceKey("arrowDown", "↓", "\x1b[B", 2),
    sequenceKey("arrowRight", "→", "\x1b[C", 2),
  ],
];
