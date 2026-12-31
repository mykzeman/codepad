# Update feed

Every installed copy of Codepad reads these files, from the `master` branch,
to find out whether there is a new version. The address is `updateUrl` in
[`build/product.json`](../build/product.json). VSCodium's own updates are
never offered.

While a file is `{}`, there is no update. There is one file for each way of
installing Codepad on Windows:

| Folder | Installed with |
|---|---|
| `user` | `CodepadUserSetup-x64-<version>.exe` |
| `system` | `CodepadSetup-x64-<version>.exe` |
| `msi` | `Codepad-x64-<version>.msi` |
| `archive` | the `.zip` |

## How an update gets here

[`windows-build.yml`](../.github/workflows/windows-build.yml) does it all when
something that changes the app is merged to `master`. It builds Codepad, and
if it installs, works and updates itself on clean Windows machines, it runs
[`publish-release.sh`](../build/publish-release.sh). That publishes a
[release](https://github.com/mykzeman/codepad/releases) and fills in
`user/latest.json`. If anything fails, nothing is released. The other files
stay `{}`, since only the installer for one user is made.

Codepad looks here half a minute after it starts and then every hour. It
downloads a new version by itself, and says when it is ready and only needs a
restart.

```json
{
  "url": "https://github.com/mykzeman/codepad/releases/download/<version>/<file>",
  "name": "<version>",
  "version": "<BUILD_SOURCEVERSION from .codepad-build.env>",
  "productVersion": "<version, without leading zeros in its third part>.0",
  "timestamp": "<release time in milliseconds, from `date +%s%3N`>",
  "sha256hash": "<from `sha256sum <file>`>"
}
```

An update is only offered if `productVersion` is higher than the installed
version. People can ask for a wait, in hours after `timestamp`, with the
`update.minReleaseAge` setting.

## Test copies

Adding the label `testers` to a pull request offers each build that passes to
people with a test copy, before it is merged. A test copy is installed once,
from a [release](https://github.com/mykzeman/codepad/releases) marked
"Pre-release", and updates itself from then on. Those files are public, like
everything in this repo, but nobody with an ordinary copy is offered them.

Test copies read the same kind of `latest.json`, from the `test-updates`
branch. The first release after that is offered to them too, and makes them
ordinary copies. Take the label off to stop making test versions.

Everything but a release says inside the app that it is a development build.

## Withdrawing a bad release

Put `{}` back in `user/latest.json` on `master`. Nobody is offered it from
then on. Whoever already has it gets the next release, which is always
numbered higher.
