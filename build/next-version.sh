#!/usr/bin/env bash
# Prints the version for the next release: the VS Code version, followed by a
# four-digit number that goes up by one with each release, e.g. 1.143.18901
# for VS Code 1.143.1.
#
# Builds that aren't released are numbered after the hour of the year, which
# stays under 8808. Starting at 8900 means that every release is newer than
# any test copy, also after a new year.
#
# Usage: git ls-remote --tags origin | next-version.sh <VS Code version>
set -euo pipefail

vscode_version="$1"
last=$( sed -nE "s#^.*refs/tags/${vscode_version//./\\.}([0-9]{4})\$#\1#p" | sort | tail -1 )
last="${last:-8899}"
next=$(( 10#${last} + 1 ))

if (( next > 9999 )); then
  echo "Error: no release numbers left for VS Code ${vscode_version}. Move to a newer VSCodium." >&2
  exit 1
fi
echo "${vscode_version}${next}"
