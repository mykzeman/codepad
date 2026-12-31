#!/usr/bin/env bash
# Builds VSCodium under Codepad branding, using build/product.json (this
# repo's tracked override file) merged on top of VSCodium's own
# product.json by its existing `prepare_vscode.sh` merge step.
#
# The vendored VSCodium/vscode checkout lives OUTSIDE this repo entirely
# (default: $HOME/codepad-vscodium-build, override with
# CODEPAD_VSCODIUM_DIR) - it must not be anywhere under this workspace's
# npm workspace root. tsgo's typecheck of vscode's own
# mermaid-markdown-features extension walks up ancestor node_modules/@types
# directories looking for "vscode" and picks up this repo's own
# @types/vscode (a devDependency of codepad-vscode-extension) if the
# vendored tree is nested inside the workspace, producing hundreds of
# spurious duplicate-identifier errors against the extension's in-tree
# vscode.d.ts include. Confirmed by relocating outside the workspace.
#
# Run from anywhere, with the toolchain PATH and vs2022_install already
# set up per build/README.md. Pass -s to skip re-fetching the vscode
# source (still resets and reapplies patches, and still does a full
# recompile - there's no fast incremental-resume after a prior run).
# Pass -p to also make the installer, in $CODEPAD_VSCODIUM_DIR/assets.
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VSCODIUM_DIR="${CODEPAD_VSCODIUM_DIR:-${HOME}/codepad-vscodium-build}"

if [[ ! -d "${VSCODIUM_DIR}" ]]; then
  echo "Error: ${VSCODIUM_DIR} not found. Clone it first:"
  echo "  git clone --depth 1 https://github.com/VSCodium/vscodium.git \"${VSCODIUM_DIR}\""
  exit 1
fi

SKIP_SOURCE="no"
MAKE_INSTALLER="no"
while getopts ":sp" opt; do
  case "${opt}" in
    s) SKIP_SOURCE="yes" ;;
    p) MAKE_INSTALLER="yes" ;;
    *) ;;
  esac
done

cp "${SCRIPT_DIR}/product.json" "${VSCODIUM_DIR}/product.json"

# Codepad's own source patches (welcome page, tagline, etc.), applied last
# by prepare_vscode.sh via its designated `patches/user/` hook, on top of
# VSCodium's own patches. Cleared and repopulated each run so a patch
# removed from build/patches/user/ doesn't linger in the vendored tree.
mkdir -p "${VSCODIUM_DIR}/patches/user"
rm -f "${VSCODIUM_DIR}/patches/user/"*.patch
cp "${SCRIPT_DIR}/patches/user/"*.patch "${VSCODIUM_DIR}/patches/user/"

# Icon source SVGs (build/icons/README.md) - copied over only once real
# files are dropped in; the README alone has nothing to copy.
if compgen -G "${SCRIPT_DIR}/icons/stable/*.svg" > /dev/null; then
  cp "${SCRIPT_DIR}/icons/stable/"*.svg "${VSCODIUM_DIR}/icons/stable/"
fi

cd "${VSCODIUM_DIR}"

export APP_NAME="Codepad"
export ASSETS_REPOSITORY="VSCodium/vscodium"
export BINARY_NAME="codepad"
export CI_BUILD="no"
# Where "Report Issue" and the like go.
export GH_REPO_PATH="mykzeman/codepad"
export ORG_NAME="Codepad"
export SHOULD_BUILD="yes"
export SKIP_ASSETS="yes"
export SKIP_BUILD="no"
export SKIP_SOURCE="${SKIP_SOURCE}"
export VSCODE_LATEST="no"
export VSCODE_QUALITY="stable"
export VSCODE_SKIP_NODE_VERSION_CHECK="yes"

case "${OSTYPE}" in
  darwin*)
    export OS_NAME="osx"
    ;;
  msys* | cygwin*)
    export OS_NAME="windows"
    ;;
  *)
    export OS_NAME="linux"
    ;;
esac

UNAME_ARCH=$(uname -m)
if [[ "${UNAME_ARCH}" == "aarch64" || "${UNAME_ARCH}" == "arm64" ]]; then
  export VSCODE_ARCH="arm64"
else
  export VSCODE_ARCH="x64"
fi

# Some native modules need Spectre-mitigated libraries, which Visual Studio
# installs per toolset version. A VS update can switch the default to a newer
# toolset without them (MSB8040), so fall back to the newest one that has
# them. MSBuild reads VCToolsVersion from the environment.
if [[ "${OS_NAME}" == "windows" && -n "${vs2022_install}" && -z "${VCToolsVersion}" ]]; then
  VC_DIR="$(cygpath -u "${vs2022_install}")/VC"
  VC_DEFAULT="$(tr -d '[:space:]' < "${VC_DIR}/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt" || true)"
  if [[ ! -d "${VC_DIR}/Tools/MSVC/${VC_DEFAULT}/lib/spectre/${VSCODE_ARCH}" ]]; then
    VC_FALLBACK="$(cd "${VC_DIR}/Tools/MSVC" && ls -d */lib/spectre/"${VSCODE_ARCH}" 2> /dev/null | cut -d/ -f1 | sort -V | tail -1 || true)"
    if [[ -z "${VC_FALLBACK}" ]]; then
      echo "Error: no installed C++ toolset has Spectre-mitigated libraries for ${VSCODE_ARCH} - see build/README.md."
      exit 1
    fi
    echo "C++ toolset ${VC_DEFAULT} has no Spectre-mitigated libraries, using ${VC_FALLBACK} instead."
    export VCToolsVersion="${VC_FALLBACK}"
  fi
fi

export NODE_OPTIONS="--max-old-space-size=8192"

echo "Building Codepad (APP_NAME=${APP_NAME}, BINARY_NAME=${BINARY_NAME}, SKIP_SOURCE=${SKIP_SOURCE})"

BUILD_ENV_FILE="${VSCODIUM_DIR}/.codepad-build.env"

if [[ "${SKIP_SOURCE}" == "no" ]]; then
  rm -rf vscode* VSCode*
  . get_repo.sh
  . version.sh

  # get_repo.sh/version.sh only export these into this process; -s runs
  # need them too but skip both scripts, so cache them here. Without this,
  # RELEASE_VERSION stays empty on a -s run, prepare_vscode.sh writes an
  # empty package.json "version", and packaging fails late with an opaque
  # `rcedit.exe ... Unable to parse version string for FileVersion`.
  {
    echo "MS_TAG=\"${MS_TAG}\""
    echo "MS_COMMIT=\"${MS_COMMIT}\""
    echo "RELEASE_VERSION=\"${RELEASE_VERSION}\""
    echo "BUILD_SOURCEVERSION=\"${BUILD_SOURCEVERSION}\""
  } > "${BUILD_ENV_FILE}"
else
  if [[ ! -f "${BUILD_ENV_FILE}" ]]; then
    echo "Error: ${BUILD_ENV_FILE} not found - run without -s at least once first."
    exit 1
  fi
  . "${BUILD_ENV_FILE}"
  export MS_TAG MS_COMMIT RELEASE_VERSION BUILD_SOURCEVERSION

  # prepare_vscode.sh (called from build.sh) reapplies patches
  # unconditionally on every run, so a prior run's patched tree must be
  # reset back to its pre-patch state first, or the reapply fails against
  # an already-modified tree. Mirrors dev/build.sh's own -s handling.
  cd vscode || { echo "'vscode' dir not found"; exit 1; }
  git add .
  git reset -q --hard HEAD
  while [[ -n "$(git log -1 | grep "VSCODIUM HELPER")" ]]; do
    git reset -q --hard HEAD~
  done
  rm -rf .build out*
  # build_cli.sh's own `mkdir openssl` (no -p) fails if a prior run's
  # extracted @vscode/openssl-prebuilt tarball is still sitting here -
  # gitignored, so `git reset --hard` above doesn't touch it.
  rm -rf cli/openssl
  cd ..
fi

# The installer shows this file, and the app comes with it. VSCodium's own
# licence has to stay in it. The byte order mark tells old Windows programs
# that the text is UTF-8.
{
  printf '\xEF\xBB\xBF'
  echo "Codepad is built on VSCodium and Visual Studio Code. Codepad's own work, copyright (c) 2026 mykzeman, is under the first licence below. VSCodium and Visual Studio Code are under the second. Help > Credits in Codepad names the other work in it."
  echo
  # The same permission as in README.md and CREDITS.md.
  echo "You may also use Codepad at work. On top of its licence, anyone may install, use and adapt Codepad for their own work, including at a paid job and to make things that they sell. Employers may do so for their staff. What you make with Codepad is yours. Selling Codepad itself, or a changed version of it, is still not allowed."
  printf '\n----------------------------------------\n\n'
  cat "${SCRIPT_DIR}/../LICENSE"
  printf '\n----------------------------------------\n\n'
  git show HEAD:LICENSE
} > LICENSE

# build.sh sources this to make the installer's copy of it. See license-rtf.mjs.
cat > build/windows/rtf/make.sh <<EOF
cd "\$( dirname "\${BASH_SOURCE[0]}" )"/../../../vscode || exit 1
node "${SCRIPT_DIR}/license-rtf.mjs" LICENSE.txt LICENSE.rtf
EOF

# build.sh sources install_inno_update.sh to download VSCodium's updater. This
# puts Codepad's own in its place. See build-updater.sh.
if [[ "${OS_NAME}" == "windows" ]]; then
  if command -v cargo > /dev/null; then
    git checkout -q build/windows/install_inno_update.sh
    bash "${SCRIPT_DIR}/build-updater.sh" "${VSCODIUM_DIR}" "${VSCODIUM_DIR}/inno_updater.exe"
    echo "cp \"${VSCODIUM_DIR}/inno_updater.exe\" ./build/win32/inno_updater.exe" > build/windows/install_inno_update.sh
  elif [[ "${MAKE_INSTALLER}" == "yes" ]]; then
    echo "Error: making the installer needs Rust (https://rustup.rs)."
    exit 1
  fi
fi

# Regenerates the .exe icon, Start Menu/taskbar tiles, and the empty-editor
# "letterpress" watermark (light/dark/hcLight/hcDark) from
# build/icons/stable/codium_cnl.svg, so build.sh's own packaging step (which
# calls rcedit against resources/win32/code.ico) embeds Codepad's icon
# instead of VSCodium's stock one, and the watermark shows the keyboard mark
# instead of the stock logo. Written into the src/stable/ overlay, which
# prepare_vscode.sh (called from build.sh) copies over vscode/ - writing
# into vscode/ directly gets overwritten by that copy with the stock icons.
# Must run before build.sh. Requires Pillow
# (`python3 -m pip install --user Pillow`); skips quietly if python3 or
# Pillow aren't available, leaving all of these as VSCodium's stock assets.
if command -v python3 &> /dev/null && python3 -c "import PIL" &> /dev/null; then
  python3 "${SCRIPT_DIR}/generate-icons.py" "${VSCODIUM_DIR}"
else
  echo "python3/Pillow not available - skipping icon generation, stock icon will be used."
fi

# The custom title bar's own icon (rendered as part of the web UI, not the
# native window icon - untouched by the .ico work above) is just a plain
# SVG file, no rasterization needed. VSCodium's own icons/build_icons.sh
# would populate this from codium_clt.svg too if we ran it; since we don't,
# copy it directly - into the overlay, for the same reason as above.
if [[ -f "${SCRIPT_DIR}/icons/stable/codium_clt.svg" ]]; then
  cp "${SCRIPT_DIR}/icons/stable/codium_clt.svg" "src/stable/src/vs/workbench/browser/media/code-icon.svg"
fi

. build.sh

# build.sh's packaging above has no knowledge of Codepad's own extension, so
# add it to the packaged app. Without it, the welcome page's and menus'
# Codepad entries point at commands nothing has registered. Must stay before
# anything that makes an installer or archive from the packaged app.
bash "${SCRIPT_DIR}/bundle-extension.sh" "${VSCODIUM_DIR}/VSCode-win32-${VSCODE_ARCH}"

if [[ "${MAKE_INSTALLER}" == "yes" ]]; then
  # Only the installer for one user, which needs no administrator rights.
  # In a subshell, since prepare_assets.sh changes folder and settings.
  (
    export SHOULD_BUILD_ZIP="no" SHOULD_BUILD_EXE_SYS="no" SHOULD_BUILD_MSI="no" SHOULD_BUILD_MSI_NOUP="no"
    export SHOULD_BUILD_REH="no" SHOULD_BUILD_REH_WEB="no" SHOULD_BUILD_CLI="no"
    . prepare_assets.sh
  )
  ls -l assets
fi
