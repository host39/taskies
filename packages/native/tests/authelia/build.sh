#!/usr/bin/env bash
# Build and install only in a private source copy on an ephemeral GitHub runner.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
work=$(mktemp -d "$RUNNER_TEMP/authelia.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/taskies"
git archive HEAD | tar -x -C "$work/taskies"
cd "$work/taskies"
export AUTHELIA_TEST_DIR="$work"
(
  umask 077
  source apps/api/tests/authelia/certificate.sh
  rm "$work/ca.key"
)
bash packages/native/tests/authelia/trust.sh
pnpm install --frozen-lockfile
make wasm
TASKIES_NATIVE=1 pnpm --filter @taskies/web build
case "$1" in
  desktop)
    pnpm --filter @taskies/dca tauri build --bundles deb
    bash apps/dca/tests/installed/run-oidc.sh
    ;;
  android)
    export NDK_HOME="$ANDROID_NDK_LATEST_HOME"
    pnpm --filter @taskies/apk tauri android build --debug --apk --split-per-abi --target x86_64
    (cd apps/apk/gen/android && ./gradlew :app:assembleX86_64DebugAndroidTest -x :app:rustBuildX86_64Debug)
    bash apps/apk/tests/oidc/run-hosted.sh apps/apk/gen/android/app/build/outputs/apk
    ;;
  *) exit 2 ;;
esac
