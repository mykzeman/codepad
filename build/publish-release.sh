#!/usr/bin/env bash
# Publishes an installer as a GitHub release, then offers it to every
# installed copy of Codepad by filling in the update feed on master
# (see updates/README.md). Run by .github/workflows/windows-build.yml. Can be
# run again if it stopped halfway.
#
# Usage: publish-release.sh <installer.exe>
# Needs GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, and from the build:
# RELEASE_VERSION, BUILD_SOURCEVERSION, VSCODIUM_TAG and VSCODIUM_COMMIT.
set -euo pipefail

installer="$1"
file=$( basename "${installer}" )
sha256=$( sha256sum "${installer}" | cut -d' ' -f1 )
url="https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_VERSION}/${file}"

if gh release view "${RELEASE_VERSION}" > /dev/null 2>&1; then
  gh release upload "${RELEASE_VERSION}" "${installer}" --clobber
else
  gh release create "${RELEASE_VERSION}" "${installer}" \
    --target "${GITHUB_SHA}" --title "Codepad ${RELEASE_VERSION}" --generate-notes \
    --notes "Download \`${file}\` to install Codepad on Windows. If you already have it, it updates by itself. Based on VSCodium ${VSCODIUM_TAG}."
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

# In a folder of its own, since this script is part of the checkout. Tried
# again if something else is merged to master at the same moment.
master=$( mktemp -d )
git fetch -q origin master
git worktree add -q --detach "${master}" origin/master
cd "${master}"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
for try in 1 2 3 4 5; do
  git fetch -q origin master
  git reset -q --hard origin/master
  echo "${feed}" > updates/stable/win32/x64/user/latest.json
  echo "${vscodium}" > build/vscodium.json
  git commit -q -a -m "Offer Codepad ${RELEASE_VERSION} as an update"
  if git push -q origin HEAD:master; then
    echo "Codepad ${RELEASE_VERSION} is out."
    exit 0
  fi
  sleep $(( try * 5 ))
done
echo "Error: couldn't write the update feed to master." >&2
exit 1
