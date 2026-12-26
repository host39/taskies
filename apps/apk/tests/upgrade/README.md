# Disposable Android Upgrade Test

This test checks Android's in-place upgrade of two non-debug Taskies builds that have increasing version codes and the same signing certificate. It uses a fresh local x86-64 emulator and a key generated for this run.

## Hosted Run

In **Desktop and mobile apps**, enable **Verify a same-key Android upgrade on a disposable emulator**. The job builds two non-debug x86-64 Taskies APKs from the selected commit. It uses distinct version names and codes from the normal release config helper. It signs and installs them on a fresh API 35 emulator without publishing the results.

```bash
gh workflow run native.yml --ref "$branch" -f installed_android_upgrade=true
```

## Local Run

Use SDK 37, the configured NDK, Java, and the `x86_64-linux-android` Rust target. The test emulator can use Android API 35.

```bash
upgrade_build=$(mktemp -d)
bash apps/apk/tests/upgrade/build.sh "$upgrade_build"
```

Set `ANDROID_SERIAL` to the fresh emulator shown by `adb devices`. Run the check from the repository root.

```bash
bash apps/apk/tests/upgrade/verify.sh "$upgrade_build/1.apk" "$upgrade_build/2.apk"
```

The check refuses an existing Taskies installation. It verifies both APK certificates before installing, checks the older version, then installs the newer version using Android's replace operation. It verifies the newer version and the same first installation time. The signing key and signed APKs are removed automatically. The newer app is left installed on the test emulator.

The two builds are from the same commit. This checks package replacement with a higher version code and the same certificate. Migration between different source revisions needs a separate test.
