#!/usr/bin/env bash
# Build the two release APKs for the disposable upgrade test.
set -euo pipefail

if [[ $# != 1 || ! -d "$1" ]]; then
  echo "Pass an existing APK output directory." >&2
  exit 2
fi
output=$(cd "$1" && pwd)
root=$(cd "$(dirname "$0")/../../../.." && pwd)
cd "$root"
test ! -e "$output/1.apk"
test ! -e "$output/2.apk"

make wasm
TASKIES_NATIVE=1 pnpm --filter @taskies/web build
build_dir=apps/apk/gen/android/app/build/outputs/apk/x86_64/release
for version in 1 2; do
  config=$(ANDROID_RELEASE_TAG="v0.1.0-upgrade-test.$version" GITHUB_RUN_NUMBER="$version" \
    node scripts/android-release-config.mjs)
  pnpm --filter @taskies/apk tauri android build --apk --split-per-abi --target x86_64 --config "$config"
  apk=$(node - "$build_dir/output-metadata.json" "$version" <<'JS'
const fs = require("node:fs");
const [metadataPath, version] = process.argv.slice(2);
const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
const artifacts = metadata.elements.filter(({ versionCode }) => versionCode === Number(version));
if (metadata.applicationId !== "app.taskies" || artifacts.length !== 1) {
  throw new Error("Expected one APK for the requested Taskies version.");
}
const { outputFile } = artifacts[0];
if (typeof outputFile !== "string" || !/^[\w.-]+-release-unsigned\.apk$/.test(outputFile)) {
  throw new Error("Expected an unsigned release APK.");
}
process.stdout.write(outputFile);
JS
  )
  test -s "$build_dir/$apk"
  cp -- "$build_dir/$apk" "$output/$version.apk"
done
