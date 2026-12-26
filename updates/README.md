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

## Offering an update

1. Publish a [release](https://github.com/mykzeman/codepad/releases) with the
   new files attached.
2. Fill in the matching `latest.json` and merge it to `master`. Only do this
   once the download works, because people's copies act on it by themselves.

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
version, and 120 hours after `timestamp`. That wait is the
`update.minReleaseAge` setting, which leaves time to withdraw a bad release.
Without a `timestamp`, the update is never offered.
