// Android's default version code ignores prerelease suffixes. Use the workflow's increasing
// run number for published builds so successive alphas also support in-place upgrades.
const tag = process.env.ANDROID_RELEASE_TAG;
if (!tag) {
  process.stdout.write("{}");
} else {
  const version = tag.replace(/^v/, "");
  const run = process.env.GITHUB_RUN_NUMBER ?? "";
  const versionCode = Number(run);
  if (
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
      version
    )
  ) {
    throw new Error("Android releases require a semantic version tag.");
  }
  if (
    !/^[1-9]\d*$/.test(run) ||
    !Number.isSafeInteger(versionCode) ||
    versionCode > 2_100_000_000
  ) {
    throw new Error("The Android release workflow needs a valid run number for its version code.");
  }
  process.stdout.write(JSON.stringify({ version, bundle: { android: { versionCode } } }));
}
