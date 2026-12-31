/** Each language's words, most used first, for languages with no language server to suggest them. */
const KEYWORDS: Readonly<Record<string, string>> = {
  c: "return if else for while int char void const struct break continue switch case default float double long short unsigned signed static sizeof typedef enum union extern do goto include define NULL",
  cpp: "return if else for while int void const auto bool class struct public private protected std string vector break continue switch case default true false nullptr float double char long short unsigned static virtual override namespace using template typename this new delete try catch throw constexpr enum operator explicit inline friend mutable noexcept sizeof typedef do include define",
  csharp: "return if else for foreach in while var int string bool void public private protected internal static class new null true false this using namespace float double decimal char long byte object break continue switch case default try catch finally throw struct interface enum override virtual abstract sealed readonly const async await get set out ref is as do params partial record where yield",
  gdscript: "func return var if elif else for in while pass extends class_name signal const enum match self true false null and or not break continue static await super int float bool String Vector2 Vector3 Array Dictionary void print is as",
  java: "return if else for while int String boolean void public private protected static final class new null true false this super double float long char byte short break continue switch case default try catch finally throw throws import package interface enum extends implements abstract instanceof synchronized record var do",
  kotlin: "fun return val var if else for in while when class object true false null this super is as private public internal protected override open data sealed enum interface companion import package break continue try catch finally throw suspend lateinit abstract by init constructor lazy do",
  lua: "local function end return if then else elseif for in do while repeat until nil true false and or not break print pairs ipairs require goto",
  python: "def return if elif else for in while import from as class self None True False and or not is with try except finally raise pass break continue lambda yield global nonlocal assert async await del print range len str int float bool list dict set tuple",
};

export function keywordsFor(languageId: string): readonly string[] {
  return Object.hasOwn(KEYWORDS, languageId) ? KEYWORDS[languageId].split(" ") : [];
}
