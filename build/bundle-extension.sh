#!/usr/bin/env bash
# Puts Codepad's extensions inside a packaged app, next to the editor's own
# built-in extensions, so that everyone who gets the app gets Codepad's
# features. (`codepad --install-extension` would put it in the current
# user's profile instead, which neither a copy of the app nor an installer
# made from it includes.)
#
# Usage: bundle-extension.sh <packaged app folder>
# e.g. bundle-extension.sh "$HOME/codepad-vscodium-build/VSCode-win32-x64"
#
# Run `npm install` in this repo first. build-codepad.sh runs this itself.
set -e

APP_DIR="${1:?Usage: bundle-extension.sh <packaged app folder>}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Some Windows builds keep resources/ in a folder named after the version.
BUILTIN_DIR=""
for dir in "${APP_DIR}"/resources/app/extensions "${APP_DIR}"/*/resources/app/extensions; do
  if [[ -d "${dir}" ]]; then
    BUILTIN_DIR="$(cd "${dir}" && pwd)"
    break
  fi
done
if [[ -z "${BUILTIN_DIR}" ]]; then
  echo "Error: no resources/app/extensions folder in ${APP_DIR} - is it a packaged app?"
  exit 1
fi

# All of the workspace, since the extension bundles the other packages.
( cd "${REPO_DIR}" && npm run build )

# Usage: bundle <folder in extensions/> <folder in the app> <file it can't do without>...
bundle() {
  local source_dir="${REPO_DIR}/extensions/$1" target_dir="${BUILTIN_DIR}/$2" files file
  shift 2

  # The same files that a .vsix would have, going by .vscodeignore.
  files="$(cd "${source_dir}" && npx vsce ls --no-dependencies | tr -d '\r')"
  for file in "$@"; do
    if ! grep -qxF "${file}" <<< "${files}"; then
      echo "Error: ${file} is missing from the files of ${source_dir}."
      exit 1
    fi
  done

  rm -rf "${target_dir}"
  while IFS= read -r file; do
    mkdir -p "${target_dir}/$(dirname "${file}")"
    cp "${source_dir}/${file}" "${target_dir}/${file}"
  done <<< "${files}"
  echo "Added ${target_dir}"
}

bundle codepad-vscode-extension codepad package.json dist/extension.js dist/kotlinServer.js dist/THIRD-PARTY-LICENSES.txt icons/material-symbols.woff2
bundle codepad-unreal codepad-unreal package.json unreal.json
bundle codepad-unity codepad-unity package.json unity.json
bundle codepad-godot codepad-godot package.json gdscript.json csharp.json
