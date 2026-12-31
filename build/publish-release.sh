#!/usr/bin/env bash
# Publishes an installer on GitHub, then offers it to installed copies of
# Codepad by filling in their update feed (see updates/README.md). Run by
# .github/workflows/windows-build.yml. Can be run again if it stopped halfway.
#
# Usage: publish-release.sh <installer.exe> [test]
# A release goes to everyone. With "test", it only goes to test copies.
#
# Needs GH_TOKEN, GITHUB_REPOSITORY, COMMIT (what was built), and from the
# build: RELEASE_VERSION, BUILD_SOURCEVERSION, VSCODIUM_TAG and VSCODIUM_COMMIT.
set -euo pipefail

installer="$1"
channel="${2:-release}"
file=$( basename "${installer}" )
sha256=$( sha256sum "${installer}" | cut -d' ' -f1 )
url="https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_VERSION}/${file}"

if [[ "${channel}" == "test" ]]; then
  details=(
    --prerelease --title "Codepad ${RELEASE_VERSION} (test version)"
    --notes "For testers. Things may be unfinished or broken. Download \`${file}\` to install it on Windows. After that, it updates by itself."
  )
else
  details=(
    --title "Codepad ${RELEASE_VERSION}" --generate-notes
    --notes "Download \`${file}\` to install Codepad on Windows. If you already have it, it updates by itself. Based on VSCodium ${VSCODIUM_TAG}."
  )
fi
if gh release view "${RELEASE_VERSION}" > /dev/null 2>&1; then
  gh release upload "${RELEASE_VERSION}" "${installer}" --clobber
else
  gh release create "${RELEASE_VERSION}" "${installer}" --target "${COMMIT}" "${details[@]}"
fi

# People's copies act on the feed by themselves, so the download has to work.
downloaded=$( curl -fsSL --retry 5 --retry-all-errors "${url}" | sha256sum | cut -d' ' -f1 )
if [[ "${downloaded}" != "${sha256}" ]]; then
  echo "Error: ${url} is not the file that was built." >&2
  exit 1
fi

# The app compares versions without leading zeros in the third part.
IFS=. read -r major minor patch <<< "${RELEASE_VERSION}"
feed=$( jq -n \
  --arg url "${url}" --arg name "${RELEASE_VERSION}" --arg version "${BUILD_SOURCEVERSION}" \
  --arg productVersion "${major}.${minor}.$(( 10#${patch} )).0" \
  --arg timestamp "$( date +%s%3N )" --arg sha256hash "${sha256}" '$ARGS.named' )
vscodium=$( jq -n --arg tag "${VSCODIUM_TAG}" --arg commit "${VSCODIUM_COMMIT}" '$ARGS.named' )

on_github() {
  git ls-remote --exit-code --heads origin "$1" > /dev/null
}

# Usage: offer <branch>
# Works in a folder of its own, since this script is part of the checkout.
# Tried again if something else is pushed to the branch at the same moment.
offer() {
  local branch="$1" folder try
  folder=$( mktemp -d )
  git worktree add -q --detach "${folder}"
  for try in 1 2 3 4 5; do
    if on_github "${branch}"; then
      git fetch -q origin "+refs/heads/${branch}:refs/remotes/origin/${branch}"
      git -C "${folder}" checkout -q --detach -f "origin/${branch}"
    else
      # A new branch, with nothing in it but the feed.
      git -C "${folder}" checkout -q --orphan "${branch}"
      git -C "${folder}" rm -rfq --cached .
      git -C "${folder}" clean -fdq
    fi
    mkdir -p "${folder}/updates/stable/win32/x64/user"
    echo "${feed}" > "${folder}/updates/stable/win32/x64/user/latest.json"
    git -C "${folder}" add updates/stable/win32/x64/user/latest.json
    if [[ "${branch}" == "master" ]]; then
      echo "${vscodium}" > "${folder}/build/vscodium.json"
      git -C "${folder}" add build/vscodium.json
    fi
    git -C "${folder}" \
      -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
      commit -q -m "Offer Codepad ${RELEASE_VERSION} as an update"
    if git -C "${folder}" push -q origin "HEAD:refs/heads/${branch}"; then
      echo "Codepad ${RELEASE_VERSION} is offered on ${branch}."
      return
    fi
    sleep $(( try * 5 ))
  done
  echo "Error: couldn't write the update feed to ${branch}." >&2
  exit 1
}

if [[ "${channel}" == "test" ]]; then
  offer test-updates
else
  offer master
  # Test copies get releases too, and are ordinary copies from then on.
  if on_github test-updates; then
    offer test-updates
  fi
fi
