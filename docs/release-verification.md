# Verifying Release Downloads

Download the release files and their checksum list from the same [Taskies release](https://github.com/host39/taskies/releases).

| Files | Checksum list |
| --- | --- |
| Taskies API server, Authelia-only server, and web app | `SHA256SUMS-server-web.txt` |
| Linux `.deb` and AppImage | `SHA256SUMS-linux.txt` |
| Signed Android APK | `SHA256SUMS-android.txt` |
| Copilot plugin manifest and WebAssembly modules | `SHA256SUMS-copilot.txt` |

Put the files in the same directory as their checksum list. Run `sha256sum -c` with that list and check that each file reports `OK`. If you downloaded only part of a group, use `sha256sum -c --ignore-missing` and confirm the output includes each file you downloaded.

Verify the build provenance for each file with GitHub CLI. Replace `FILE` with the downloaded filename.

```sh
gh attestation verify FILE --repo host39/taskies
```

For Android, also verify the [APK certificate fingerprint](../apps/apk/README.md#release-signing) against a trusted copy before installing the first signed release.
