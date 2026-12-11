# Release signing and notarization

Mac releases are ad-hoc signed by default, which runs locally but is rejected
by Gatekeeper on other people's Macs. A public release should be signed with a
Developer ID and notarized. The release workflow does this automatically once
the secrets below exist; without them it keeps building the ad-hoc app.

## What you need

An Apple Developer account, a **Developer ID Application** certificate in
`.p12` form, and an app-specific password for notarization.

## Repository secrets

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | The `.p12` certificate, base64 encoded (`base64 -i cert.p12`) |
| `APPLE_CERTIFICATE_PASSWORD` | The password chosen when exporting the `.p12` |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | The Apple ID email |
| `APPLE_TEAM_ID` | The 10-character team ID |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password from appleid.apple.com |

## How it works

`cargo run -p xtask -- package` reads:

- `SHEET_CODESIGN_IDENTITY` (default `-`, ad-hoc): with a Developer ID, every
  nested bundle and Mach-O executable is signed first with the hardened
  runtime and a timestamp, then the app bundle. `SHEET_ENTITLEMENTS`
  (`desktop/entitlements/helper.plist`) gives Chromium's helpers the JIT
  entitlements they need.
- `SHEET_NOTARY_PROFILE` (a `notarytool` keychain profile) or `APPLE_ID`,
  `APPLE_TEAM_ID` and `APPLE_APP_SPECIFIC_PASSWORD`: the zipped app is
  submitted with `notarytool submit --wait`, then the ticket is stapled and the
  archive is rebuilt.

The release workflow stores the credentials as the keychain profile `sheet`
with `xcrun notarytool store-credentials` before packaging.

## Verifying a build

```sh
codesign --verify --deep --strict --verbose=2 Sheet.app
spctl -a -vv Sheet.app          # accepted, source=Notarized Developer ID
xcrun stapler validate Sheet.app
```

The updater also checks the signature before installing an update, and refuses
an update whose Team ID differs from the running app's.
