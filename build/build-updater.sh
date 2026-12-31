#!/usr/bin/env bash
# Builds the small program that puts an update in place, from VSCodium's
# source of it plus build/patches/inno-updater.patch. The one that VSCodium
# offers for download calls itself Visual Studio Code, and gives up if anything
# that Codepad started is still running.
#
# Needs Rust. Usage: build-updater.sh <VSCodium's folder> <exe to write>
set -e

PATCH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/patches/inno-updater.patch"
VERSION="$(sed -n 's/^INNO_VERSION="\(.*\)"\r*$/\1/p' "$1/build/windows/install_inno_update.sh")"
OUTPUT="$2"
TARGET="i686-pc-windows-msvc"
SOURCE="$(mktemp -d)"

echo "Building inno_updater ${VERSION}"
git -c advice.detachedHead=false clone -q --depth 1 --branch "v${VERSION}" https://github.com/VSCodium/inno-updater.git "${SOURCE}"
cd "${SOURCE}"
git apply --ignore-whitespace "${PATCH}"
if command -v rustup > /dev/null; then
  rustup target add "${TARGET}"
fi
# With the C++ runtime inside, since not every computer has it.
RUSTFLAGS="-C target-feature=+crt-static" cargo build --release --locked --bin inno_updater --target "${TARGET}"
EXE="target/${TARGET}/release/inno_updater.exe"
# Its windows' texts are stored with a zero byte after each letter.
if tr -d '\0' < "${EXE}" | grep -aq "Visual Studio Code"; then
  echo "Error: the updater still says Visual Studio Code."
  exit 1
fi
cp "${EXE}" "${OUTPUT}"
cd - > /dev/null
rm -rf "${SOURCE}"
