# Icons

Drop replacement icon source files here (`build/icons/stable/`), same
pattern as `build/product.json` and `build/patches/` — `build-codepad.sh`
copies them into the vendored checkout before every build, so this repo
stays the single source of truth and nothing gets lost on a rebuild.

## What goes here

VSCodium generates every platform icon (Windows `.ico`, macOS `.icns`,
Linux `.png` set) from three source SVGs — replace these:

| File | Used for |
|---|---|
| `stable/codium_cnl.svg` | Main app icon (normal color) — the primary one |
| `stable/codium_clt.svg` | Light-color variant — also used directly (as an SVG, not rasterized) for the app's custom title bar icon |
| `stable/codium_cnl_w80_b8.svg` | Normal color, scaled to 80% width with an 8pt border |

## How the Windows `.exe` icon actually gets generated

VSCodium's own `icons/build_icons.sh` needs a toolchain not installed on
this machine (`icns2png`, `composite`, `convert`/ImageMagick, `png2icns`,
`icotool`, `rsvg-convert`), and — worth knowing — **nothing in the normal
build calls it automatically anyway**; it's a separate manual step VSCodium
expects you to run yourself before building.

Since `codium_cnl.svg`'s paths are all simple axis-aligned rectangles (no
curves — see `build/generate-icons.py`'s docstring), `build-codepad.sh`
instead rasterizes it directly with Pillow and writes into the vendored
checkout's `src/stable/` overlay before `build.sh` runs. (Not into `vscode/`
directly: `prepare_vscode.sh` begins with `cp -rp src/stable/* vscode/`, which
would overwrite our files with VSCodium's stock icons.) The paths below are
relative to that overlay:

- `resources/win32/code.ico` (16/24/32/48/256px) — the `.exe`'s own icon,
  picked up by `build.sh`'s packaging step (which calls `rcedit` against
  that file) instead of VSCodium's stock icon.
- `resources/win32/code_70x70.png` and `code_150x150.png` — the Start
  Menu/taskbar tile assets referenced by
  `resources/win32/VisualElementsManifest.xml`. **Easy to miss**: these are
  a completely separate mechanism from the `.exe` icon above — fixing one
  does nothing for the other. Sizes/offsets (logo rendered smaller than the
  canvas, not simply centered) match VSCodium's own `build_icons.sh`
  exactly, including the 150×150 one being deliberately biased toward the
  top: Windows overlays the manifest's `ShortDisplayName` text below the
  logo when `ShowNameOnSquare150x150Logo="on"`.

That manifest's `ShortDisplayName="VSCodium"` is a separate hardcoded string
in `resources/win32/VisualElementsManifest.xml` (not derived from
`product.json`'s `nameShort` the way most other identity fields are) —
fixed via `build/patches/user/02-visual-elements-shortname.patch`, the same
mechanism as the tagline/welcome-page patches.

**A fourth, separate icon**: the app's own custom title bar (rendered as
part of the web UI, not the native window chrome) draws
`src/vs/workbench/browser/media/code-icon.svg` directly — a totally
different mechanism from all three above, and the one most likely to still
show the old logo after "fixing the icon," since it's not a `.ico`/`.png`
at all. `build-codepad.sh` copies `codium_clt.svg` there directly (plain
file copy, no rasterization needed since it's used as an SVG in place).

**A fifth**: the empty-editor-area "letterpress" watermark
(`src/vs/workbench/browser/parts/editor/media/letterpress-{light,dark,
hcLight,hcDark}.svg`) — arguably the most *visible* of all five once you
notice it, since it's a large, prominent shape in the middle of an empty
editor. `generate-icons.py`'s `generate_letterpress()` builds real vector
SVG (not rasterized) for all four theme variants, matching VSCodium's own
colors/opacities (`#B2B2B2` at 10%/30% for light/dark, full-opacity
`#B2B2B2`/`#3C3C3C` for the high-contrast pair) exactly. The original is one
solid silhouette path; `codium_cnl.svg` is two-tone (black body + white
key-cutouts) — flattening both to one opacity would lose the keyboard shape
entirely, so the "key" paths render at 40% of the body's opacity instead,
preserving the shape while staying within the same muted watermark look.
(There are two more `letterpress-sessions-*.svg` files under
`src/vs/sessions/contrib/chat/browser/media/` for a Chat Sessions panel —
left alone, since they're an unrelated illustration for that feature, not
app branding, and aren't just a recolor of the logo.)

**A sixth**: the installer's own pictures, `resources/win32/inno-*.bmp`.
`generate-icons.py` replaces each one with the logo at the same size.

Needs `python3 -m pip install --user Pillow`; silently falls back to
VSCodium's stock assets for all of these if `python3`/Pillow aren't available
(the title-bar SVG copy doesn't need Pillow and always runs on its own).

**This only works because the current artwork is rectangle-only.** If a
future logo has curves, either extend `generate-icons.py`'s path parser
(most SVG-authoring tools can export curves as polygon approximations, which
would still work with a rect/polygon parser) or install the real toolchain
and run `icons/build_icons.sh` in the vendored checkout instead. macOS
(`.icns`) and Linux (`.png` set) icons aren't generated by either path yet —
only the two Windows assets above have a working pipeline right now.
