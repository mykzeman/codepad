#!/usr/bin/env python3
"""
Makes the app's icons from Google's Material Symbols (Apache License 2.0):
a font with only the icons Codepad uses, a product icon theme (buttons and
views) and a file icon theme (the Explorer and tabs), all in
extensions/codepad-vscode-extension/icons/.

The Sharp style is used because its square corners suit Codepad's logo.
Icons not listed here, such as GitHub's logo, stay the editor's own.

Only needed after changing the lists below; the results are in the repo.

Usage: pip install fonttools brotli
       npm pack @material-symbols/font-400 && tar xzf material-symbols-font-400-*.tgz
       python3 generate-ui-icons.py package/material-symbols-sharp.woff2
"""
import json
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

ICONS_DIR = Path(__file__).parent.parent / "extensions" / "codepad-vscode-extension" / "icons"
FONT_NAME = "material-symbols.woff2"
FONT_ID = "material-symbols"

# Google's name: the editor's names for the same thing.
PRODUCT_ICONS = {
    "account_circle": "account",
    "add": "add add-small plus",
    "archive": "archive",
    "arrow_downward": "arrow-down arrow-small-down",
    "arrow_back": "arrow-left arrow-small-left",
    "arrow_forward": "arrow-right arrow-small-right",
    "arrow_upward": "arrow-up arrow-small-up",
    "swap_horiz": "arrow-swap",
    "attach_file": "attach",
    "science": "beaker",
    "notifications": "bell",
    "notifications_off": "bell-slash",
    "notifications_unread": "bell-dot",
    "format_bold": "bold",
    "book_2": "book",
    "bookmark": "bookmark",
    "business_center": "briefcase",
    "public": "browser globe",
    "bug_report": "bug debug",
    "build": "build tools wrench",
    "calendar_today": "calendar",
    "match_case": "case-sensitive",
    "check": "check",
    "done_all": "check-all",
    "checklist": "checklist tasklist",
    "keyboard_arrow_down": "chevron-down",
    "keyboard_arrow_left": "chevron-left",
    "keyboard_arrow_right": "chevron-right",
    "keyboard_arrow_up": "chevron-up",
    "memory": "chip circuit-board",
    "close": "close chrome-close remove-close x",
    "crop_square": "chrome-maximize primitive-square",
    "minimize": "chrome-minimize",
    "filter_none": "chrome-restore",
    "block": "circle-slash",
    "clear_all": "clear-all",
    "content_paste": "clippy",
    "schedule": "clock watch",
    "cloud": "cloud",
    "cloud_download": "cloud-download",
    "cloud_upload": "cloud-upload",
    "code": "code file-code",
    "collapse_all": "collapse-all",
    "expand_all": "expand-all",
    "palette": "color-mode paintcan symbol-color",
    "chat_bubble": "comment",
    "add_comment": "comment-add",
    "forum": "comment-discussion",
    "difference": "compare-changes diff diff-multiple",
    "explore": "compass",
    "content_copy": "copy",
    "file_copy": "files",
    "credit_card": "credit-card",
    "remove": "dash remove remove-small",
    "dashboard": "dashboard",
    "database": "database",
    "play_arrow": "debug-start debug-continue play run",
    "pest_control": "debug-alt debug-alt-small",
    "pause": "debug-pause",
    "restart_alt": "debug-restart debug-rerun",
    "step_into": "debug-step-into",
    "step_out": "debug-step-out",
    "step_over": "debug-step-over",
    "stop": "debug-stop",
    "terminal": "debug-console terminal console",
    "download": "desktop-download download",
    "photo_camera": "device-camera",
    "videocam": "device-camera-video",
    "desktop_windows": "device-desktop vm window",
    "undo": "discard",
    "edit": "edit pencil rename",
    "more_horiz": "ellipsis kebab-horizontal more",
    "more_vert": "kebab-vertical",
    "ink_eraser": "eraser",
    "error": "error issues issue-opened important",
    "extension": "extensions",
    "visibility": "eye eye-watch",
    "visibility_off": "eye-closed eye-unwatch",
    "rate_review": "feedback code-review",
    "description": "file file-text symbol-file",
    "note_add": "new-file file-add",
    "image": "file-media",
    "picture_as_pdf": "file-pdf",
    "folder": "folder file-directory symbol-folder root-folder",
    "folder_open": "folder-opened root-folder-opened folder-active",
    "create_new_folder": "new-folder file-directory-create",
    "folder_zip": "file-zip",
    "filter_list": "filter list-filter",
    "flag": "flag milestone",
    "local_fire_department": "flame",
    "unfold_less": "fold",
    "unfold_more": "unfold",
    "sports_esports": "game",
    "settings": "gear settings-gear",
    "tune": "settings",
    "redeem": "gift",
    "commit": "git-commit",
    "merge": "git-merge",
    "call_split": "repo-forked git-fork-private",
    "drag_indicator": "gripper",
    "monitoring": "graph graph-line pulse",
    "history": "history",
    "home": "home",
    "inbox": "inbox",
    "info": "info",
    "format_italic": "italic",
    "data_object": "json symbol-object bracket",
    "key": "key",
    "keyboard": "keyboard",
    "keyboard_tab": "keyboard-tab indent",
    "balance": "law",
    "layers": "layers",
    "view_quilt": "layout editor-layout",
    "bottom_panel_close": "layout-panel",
    "bottom_panel_open": "layout-panel-off",
    "left_panel_close": "layout-sidebar-left",
    "left_panel_open": "layout-sidebar-left-off",
    "right_panel_close": "layout-sidebar-right right-panel-hide",
    "right_panel_open": "layout-sidebar-right-off right-panel-show",
    "library_books": "library",
    "lightbulb": "light-bulb lightbulb lightbulb-empty lightbulb-autofix",
    "link": "link",
    "open_in_new": "link-external open-in-window empty-window",
    "format_list_bulleted": "list-unordered list-flat",
    "format_list_numbered": "list-ordered",
    "account_tree": "list-tree type-hierarchy",
    "progress_activity": "loading",
    "lock": "lock lock-small",
    "lock_open": "unlock",
    "login": "sign-in log-in",
    "logout": "sign-out log-out",
    "mail": "mail",
    "map": "map",
    "markdown": "markdown",
    "campaign": "megaphone",
    "alternate_email": "mention",
    "menu": "menu three-bars",
    "mic": "mic",
    "mic_off": "mic-off",
    "school": "mortar-board",
    "open_with": "move",
    "select_window": "multiple-windows",
    "volume_off": "mute",
    "volume_up": "unmute",
    "splitscreen_right": "split-horizontal",
    "splitscreen_bottom": "split-vertical",
    "output": "output",
    "package_2": "package symbol-package symbol-module",
    "check_circle": "pass issue-closed",
    "person": "person",
    "person_add": "person-add",
    "group": "organization",
    "pie_chart": "pie-chart",
    "keep": "pin pinned",
    "play_circle": "play-circle",
    "power": "plug",
    "preview": "preview open-preview",
    "help": "question",
    "redo": "redo",
    "manage_search": "references search-fuzzy",
    "refresh": "refresh",
    "regular_expression": "regex",
    "find_replace": "replace replace-all",
    "reply": "reply",
    "rocket_launch": "rocket",
    "rss_feed": "rss",
    "save": "save save-all",
    "save_as": "save-as",
    "fullscreen": "screen-full",
    "fullscreen_exit": "screen-normal",
    "search": "search",
    "send": "send",
    "dns": "server server-process",
    "share": "share",
    "shield": "shield",
    "mood": "smiley",
    "device_hub": "source-control git-branch",
    "auto_awesome": "sparkle",
    "star": "star star-empty",
    "stop_circle": "stop-circle",
    "data_array": "symbol-array",
    "toggle_on": "symbol-boolean",
    "schema": "symbol-class symbol-structure symbol-struct",
    "lock_clock": "symbol-constant",
    "format_list_numbered_rtl": "symbol-enum",
    "bolt": "symbol-event zap",
    "label": "symbol-field tag",
    "function": "symbol-function symbol-method symbol-constructor",
    "hub": "symbol-interface",
    "category": "symbol-misc",
    "code_blocks": "symbol-snippet symbol-namespace",
    "numbers": "symbol-number symbol-numeric",
    "calculate": "symbol-operator",
    "input": "symbol-parameter",
    "handyman": "symbol-property",
    "straighten": "symbol-ruler symbol-unit",
    "abc": "symbol-string symbol-text symbol-key",
    "variables": "symbol-variable variable",
    "sync": "sync",
    "table": "table",
    "target": "target",
    "thumb_up": "thumbsup",
    "thumb_down": "thumbsdown",
    "delete": "trash trashcan",
    "arrow_drop_down": "triangle-down",
    "arrow_left": "triangle-left",
    "arrow_right": "triangle-right",
    "arrow_drop_up": "triangle-up",
    "verified": "verified",
    "warning": "warning",
    "space_bar": "whitespace",
    "match_word": "whole-word",
    "wrap_text": "word-wrap",
    "verified_user": "workspace-trusted",
    "gpp_maybe": "workspace-unknown",
    "gpp_bad": "workspace-untrusted",
    "zoom_in": "zoom-in",
    "zoom_out": "zoom-out",
}

# Google's name, the colour on dark and on light, file name endings, whole
# file names, and the languages for files that are known by one instead.
# Different kinds of files never share an icon, so colour is never the only
# way to tell them apart. Google's own HTML, CSS, JS and PHP icons are words,
# too small to read at this size.
FILE_ICONS = [
    ("android", "#B48CFF", "#6B3FD4", "kt kts", "", "kotlin"),
    ("coffee", "#FF9A57", "#B34700", "java", "", "java"),
    ("memory", "#7FB2FF", "#1F5FBF", "c", "", "c"),
    ("deployed_code", "#4F9BFF", "#0B4FA8", "cc cpp cxx", "", "cpp"),
    ("developer_guide", "#C9A6FF", "#7440B8", "h hh hpp hxx", "", ""),
    ("tag", "#6BD68A", "#1C7A3B", "cs", "", "csharp"),
    ("conversion_path", "#FFD54A", "#8A6500", "py pyi pyw", "", "python"),
    ("smart_toy", "#62C6F2", "#0F6C94", "gd", "", "gdscript"),
    ("dark_mode", "#8FA2FF", "#3547C4", "lua luau", "", "lua"),
    ("bolt", "#FFE066", "#7A6200", "js cjs mjs", "", "javascript"),
    ("code_blocks", "#5AA9FF", "#1A5FA8", "ts cts mts", "", "typescript"),
    ("hub", "#61DAFB", "#0A6F8A", "jsx tsx", "", "javascriptreact typescriptreact"),
    ("web", "#FF8A65", "#B83A10", "htm html xhtml", "", "html"),
    ("palette", "#64B5F6", "#1565A8", "css less sass scss", "", "css less scss"),
    ("webhook", "#A5A8F0", "#4B4FA8", "php", "", "php"),
    ("directions_run", "#5CD6E8", "#05707F", "go", "", "go"),
    ("car_gear", "#F0A07A", "#96451D", "rs", "", "rust"),
    ("diamond", "#FF7A85", "#B01E2D", "rb", "gemfile rakefile", "ruby"),
    ("raven", "#FF9B6B", "#B0420E", "swift", "", "swift"),
    ("database", "#F5B8D0", "#99305C", "db sql sqlite", "", "sql"),
    ("terminal", "#8BE28B", "#22702A", "bash bat cmd fish ps1 sh zsh", "", "bat powershell shellscript"),
    ("data_object", "#F2D06B", "#7A5B00", "json jsonc webmanifest", "", "json jsonc"),
    ("code_xml", "#FFB080", "#A04A12", "xaml xml", "", "xml"),
    ("list_alt", "#F08FC0", "#A02468", "yaml yml", "", "yaml"),
    ("settings", "#B8C0CC", "#525C6B", "cfg conf config godot ini properties toml", ".editorconfig .npmrc", "ini properties toml"),
    ("build", "#D0B090", "#77532C", "cmake csproj gradle mk props sln slnx targets vcxproj", "cmakelists.txt makefile", "makefile"),
    ("package_2", "#6FC3E8", "#17678C", "", "docker-compose.yml dockerfile", "dockerfile"),
    ("merge", "#FF8F66", "#B13E12", "", ".gitattributes .gitignore .gitmodules", "ignore"),
    ("markdown", "#8CC8FF", "#1D66A3", "md mdx", "", "markdown"),
    ("article", "#D8D8D8", "#555555", "adoc doc docx log odt rst rtf txt", "", "plaintext"),
    ("picture_as_pdf", "#FF7B7B", "#B32020", "pdf", "", ""),
    ("table", "#7BD88F", "#1E7236", "csv tsv xls xlsx", "", ""),
    ("image", "#5FD6B0", "#0C7055", "bmp gif ico jpeg jpg png psd svg tga tiff webp", "", ""),
    ("music_note", "#FF9ED2", "#A62C74", "flac mp3 ogg wav", "", ""),
    ("movie", "#C79BFF", "#7038B5", "avi mkv mov mp4 webm", "", ""),
    ("folder_zip", "#E0C080", "#75570F", "7z gz jar rar tar tgz zip", "", ""),
    ("font_download", "#E8A0A0", "#9C3A3A", "otf ttf woff woff2", "", ""),
    ("view_in_ar", "#FFB74D", "#945200", "blend dae fbx glb gltf obj stl", "", ""),
    ("landscape", "#9CCC65", "#466E14", "prefab scene tres tscn umap unity", "", ""),
    ("stadia_controller", "#F5F5F5", "#1A1A1A", "uplugin uproject", "", ""),
    ("key", "#FFCA5C", "#805600", "env key pem", ".env", ""),
    ("lock", "#C8B080", "#6B5420", "lock", "package-lock.json", ""),
    ("balance", "#E6D090", "#6E5A10", "", "copying license license.md license.txt", ""),
]
DEFAULT_FILE = ("description", "#C8C8C8", "#5C5C5C")
FOLDER = ("folder", "#FFC861", "#8F6400")
OPEN_FOLDER = ("folder_open", "#FFC861", "#8F6400")


def write_json(name, data):
    (ICONS_DIR / name).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def main():
    font = TTFont(sys.argv[1])
    code_points = {}
    for code_point, name in font.getBestCmap().items():
        code_points.setdefault(name, code_point)

    file_icons = [DEFAULT_FILE, FOLDER, OPEN_FOLDER, *FILE_ICONS]
    used = [*PRODUCT_ICONS, *(icon[0] for icon in file_icons)]
    missing = sorted({name for name in used if name not in code_points})
    if missing:
        sys.exit(f"Error: the font has no {', '.join(missing)}")

    ICONS_DIR.mkdir(exist_ok=True)
    options = subset.Options(layout_features=[], flavor="woff2", hinting=False)
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=[code_points[name] for name in used])
    subsetter.subset(font)
    subset.save_font(font, str(ICONS_DIR / FONT_NAME), options)

    def character(name):
        return f"\\{code_points[name]:x}"

    fonts = [{"id": FONT_ID, "src": [{"path": f"./{FONT_NAME}", "format": "woff2"}], "weight": "normal", "style": "normal"}]
    write_json("product-icons.json", {
        "fonts": fonts,
        "iconDefinitions": {
            theirs: {"fontCharacter": character(name), "fontId": FONT_ID}
            for name, all_theirs in PRODUCT_ICONS.items()
            for theirs in all_theirs.split()
        },
    })

    def associations(suffix):
        return {
            "file": DEFAULT_FILE[0] + suffix,
            "folder": FOLDER[0] + suffix,
            "folderExpanded": OPEN_FOLDER[0] + suffix,
            "rootFolder": FOLDER[0] + suffix,
            "rootFolderExpanded": OPEN_FOLDER[0] + suffix,
            "fileExtensions": {ending: icon[0] + suffix for icon in FILE_ICONS for ending in icon[3].split()},
            "fileNames": {name: icon[0] + suffix for icon in FILE_ICONS for name in icon[4].split()},
            "languageIds": {language: icon[0] + suffix for icon in FILE_ICONS for language in icon[5].split()},
        }

    write_json("file-icons.json", {
        "fonts": [{**fonts[0], "size": "125%"}],
        "iconDefinitions": {
            icon[0] + suffix: {"fontCharacter": character(icon[0]), "fontColor": icon[colour], "fontId": FONT_ID}
            for icon in file_icons
            for suffix, colour in (("", 1), ("_light", 2))
        },
        **associations(""),
        "light": associations("_light"),
    })


main()
