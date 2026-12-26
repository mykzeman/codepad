#!/usr/bin/env bash
# Puts Codepad's extension inside a packaged app, next to the editor's own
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
EXTENSION_DIR="${REPO_DIR}/extensions/codepad-vscode-extension"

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

# The same files that a .vsix would have, going by .vscodeignore.
FILES="$(cd "${EXTENSION_DIR}" && npx vsce ls --no-dependencies | tr -d '\r')"
for required in package.json dist/extension.js dist/kotlinServer.js; do
  if ! grep -qxF "${required}" <<< "${FILES}"; then
    echo "Error: ${required} is missing from the extension's files."
    exit 1
  fi
done

TARGET_DIR="${BUILTIN_DIR}/codepad"
rm -rf "${TARGET_DIR}"
while IFS= read -r file; do
  mkdir -p "${TARGET_DIR}/$(dirname "${file}")"
  cp "${EXTENSION_DIR}/${file}" "${TARGET_DIR}/${file}"
done <<< "${FILES}"

echo "Codepad's extension is in ${TARGET_DIR}"
