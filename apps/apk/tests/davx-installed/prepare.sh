#!/usr/bin/env bash
# Download and verify the apps for a disposable installed DAVx⁵ test.
set -euo pipefail

if [[ $# != 1 || ! -d "$1" ]]; then
  echo "Usage: $0 EXISTING_ARTIFACT_PARENT" >&2
  exit 2
fi

artifacts=$(mktemp -d "$1/taskies-davx.XXXXXX")
trap 'rm -rf -- "$artifacts"' EXIT

download() {
  local name=$1 url=$2 digest=$3
  curl --fail --silent --show-error --location --retry 2 --proto '=https' --proto-redir '=https' \
    --output "$artifacts/$name" "$url"
  if ! (cd "$artifacts" && printf '%s  %s\n' "$digest" "$name" | sha256sum --check --status); then
    echo "Publisher checksum mismatch for $name." >&2
    exit 1
  fi
}

# DAVx⁵ and jtx Board checksums are from their GitHub release assets.
download davx5.apk \
  'https://github.com/bitfireAT/davx5-ose/releases/download/v4.5.24.1-ose/davx5-405240100-4.5.24.1-ose-release.apk' \
  'cb19c237f3bd1b4e7bec7dfe594cc8faa90158883dc8a1119be57d036d2ffd4f'
download jtx-board.apk \
  'https://github.com/TechbeeAT/jtxBoard/releases/download/v2.17.04/jtxBoard-v2.17.04.apk' \
  '778eff10b62a9161d0188df13c702c94e42ca11af9b00eb3371f82e1a4558b02'
# F-Droid's signed index lists this checksum for OpenTasks 1.4.2 (version code 82200).
download opentasks.apk \
  'https://f-droid.org/repo/org.dmfs.tasks_82200.apk' \
  '7f3a1528142c8a8a0ab1ecf6b83f0620eb31cd8daa94b299149c21982e3c2f14'

trap - EXIT
printf '%s\n' "$artifacts"
