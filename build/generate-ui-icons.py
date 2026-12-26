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

# Google's name: file name endings, then whole file names.
FILE_ICONS = {
    "code": (
        "c cc cpp cs cxx dart fs gd go groovy h hh hpp hxx java js jsx kt kts lua luau m mjs cjs php pl py r rb rs "
        "scala sql swift ts tsx vb vue zig",
        "",
    ),
    "html": ("htm html xhtml xml xaml svg", ""),
    "css": ("css less sass scss", ""),
    "data_object": ("json jsonc uproject uplugin webmanifest", ""),
    "article": ("adoc doc docx md mdx rst rtf txt", ""),
    "settings": (
        "cfg conf config csproj editorconfig gradle godot ini lock properties props sln slnx targets toml tscn tres vcxproj yaml yml",
        "makefile cmakelists.txt dockerfile .gitignore .gitattributes .editorconfig .npmrc",
    ),
    "terminal": ("bash bat cmd fish ps1 sh zsh", ""),
    "image": ("bmp gif ico jpeg jpg png psd tga tiff webp", ""),
    "music_note": ("flac mp3 ogg wav", ""),
    "movie": ("avi mkv mov mp4 webm", ""),
    "folder_zip": ("7z gz jar rar tar tgz zip", ""),
    "picture_as_pdf": ("pdf", ""),
    "table": ("csv tsv xls xlsx", ""),
    "deployed_code": ("blend fbx glb gltf obj stl umap uasset", ""),
    "font_download": ("otf ttf woff woff2", ""),
    "key": ("env pem key", ".env"),
    "balance": ("", "license license.md license.txt"),
}
DEFAULT_FILE, FOLDER, OPEN_FOLDER = "description", "folder", "folder_open"
# The main languages, for files that a language is known for but not the name.
LANGUAGES = {
    "code": "c cpp csharp gdscript go java javascript javascriptreact kotlin lua php python ruby rust swift typescript typescriptreact",
    "html": "html xml",
    "css": "css less scss",
    "data_object": "json jsonc",
    "article": "markdown plaintext",
    "settings": "dockerfile ini makefile properties toml yaml",
    "terminal": "bat powershell shellscript",
}


def write_json(name, data):
    (ICONS_DIR / name).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def main():
    font = TTFont(sys.argv[1])
    code_points = {}
    for code_point, name in font.getBestCmap().items():
        code_points.setdefault(name, code_point)

    used = [*PRODUCT_ICONS, *FILE_ICONS, DEFAULT_FILE, FOLDER, OPEN_FOLDER]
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

    def by(part):
        return {ending: name for name, endings in FILE_ICONS.items() for ending in endings[part].split()}

    write_json("file-icons.json", {
        "fonts": [{**fonts[0], "size": "125%"}],
        "iconDefinitions": {
            name: {"fontCharacter": character(name), "fontId": FONT_ID}
            for name in dict.fromkeys([DEFAULT_FILE, FOLDER, OPEN_FOLDER, *FILE_ICONS])
        },
        "file": DEFAULT_FILE,
        "folder": FOLDER,
        "folderExpanded": OPEN_FOLDER,
        "rootFolder": FOLDER,
        "rootFolderExpanded": OPEN_FOLDER,
        "fileExtensions": by(0),
        "fileNames": by(1),
        "languageIds": {language: name for name, ids in LANGUAGES.items() for language in ids.split()},
    })


main()
