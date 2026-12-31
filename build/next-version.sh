#!/usr/bin/env bash
# Prints the version for the next release or test version: the VS Code
# version, followed by a four-digit number that goes up by one each time,
# e.g. 1.143.19401 for VS Code 1.143.1.
#
#    0 - 8807  builds that nobody is offered, numbered after the hour of the year
# 8808 - 9399  test versions, for people who have a test copy
# 9400 - 9999  releases
#
# So a release is newer than any test version, also after a new year.
#
# Usage: git ls-remote --tags origin | next-version.sh <VS Code version> [test]
set -euo pipefail

vscode_version="$1"
if [[ "${2:-}" == "test" ]]; then
  first=8808 last=9399
else
  first=9400 last=9999
fi

next="${first}"
while read -r number; do
  number=$(( 10#${number} ))
  if (( number >= next && number <= last )); then
    next=$(( number + 1 ))
  fi
done < <( sed -nE "s#^.*refs/tags/${vscode_version//./\\.}([0-9]{4})\$#\1#p" )

if (( next > last )); then
  echo "Error: no numbers left for VS Code ${vscode_version}. Move to a newer VSCodium." >&2
  exit 1
fi
echo "${vscode_version}${next}"
