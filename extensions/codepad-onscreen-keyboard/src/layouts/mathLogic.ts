import { literalKey, type KeyDefinition } from "../keyDefinition";

/** Math and logic operators. Ported verbatim from MathsLogicLayouts.cs. */
export const OPERATOR_ROWS: readonly (readonly KeyDefinition[])[] = [
  [
    literalKey("add", "+", 3), literalKey("subtract", "-", 3),
    literalKey("multiply", "*", 3), literalKey("divide", "/", 3),
    literalKey("modulo", "%", 3),
  ],
  [
    literalKey("assign", "=", 3), literalKey("addAssign", "+=", 3),
    literalKey("subtractAssign", "-=", 3), literalKey("equals", "==", 3),
    literalKey("notEquals", "!=", 3),
  ],
  [
    literalKey("lessThan", "<", 3), literalKey("greaterThan", ">", 3),
    literalKey("lessOrEqual", "<=", 3), literalKey("greaterOrEqual", ">=", 3),
  ],
  [
    literalKey("and", "&&", 3), literalKey("or", "||", 3),
    literalKey("not", "!", 3),
  ],
];

const KEYS_PER_ROW = 5;

/** The subset of a codepad-rules language file that operatorRows() reads. */
export interface RuleSetWithOperators {
  readonly operators?: readonly { readonly id: string; readonly text: string }[];
}

/**
 * The Math / Logic panel for a language: its operators take the place of the
 * keys above with the same id, as Python's "and" does of "&&", and the
 * others are added after them.
 */
export function operatorRows(ruleSet?: RuleSetWithOperators): readonly (readonly KeyDefinition[])[] {
  const own = new Map<string, KeyDefinition>(
    (ruleSet?.operators ?? []).map(({ id, text }) => [id, { ...literalKey(id, text, 3), label: text.trim() }]),
  );
  const rows = OPERATOR_ROWS.map((row) => row.map((key) => own.get(key.id) ?? key));
  const standard = new Set(OPERATOR_ROWS.flat().map((key) => key.id));
  const extra = [...own.values()].filter((key) => !standard.has(key.id));
  rows.push([...(rows.pop() ?? []), ...extra.splice(0, KEYS_PER_ROW - OPERATOR_ROWS[OPERATOR_ROWS.length - 1].length)]);
  while (extra.length > 0) {
    rows.push(extra.splice(0, KEYS_PER_ROW));
  }
  return rows;
}
