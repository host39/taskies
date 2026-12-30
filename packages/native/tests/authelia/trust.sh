#!/usr/bin/env bash
# Run only inside build.sh's disposable source copy. Leave Cargo's registry untouched.
set -euo pipefail
work=${AUTHELIA_TEST_DIR:?}
[[ "$PWD" == "$work/taskies" && ! -e .git ]]
lock=packages/native/Cargo.lock
version=$(awk '/^name = "tauri-plugin-http"$/ { getline; gsub(/"/, ""); print $3 }' "$lock")
checksum=$(awk '/^name = "tauri-plugin-http"$/ { getline; getline; getline; gsub(/"/, ""); print $3 }' "$lock")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$checksum" =~ ^[a-f0-9]{64}$ ]]
curl -fsSL --retry 2 "https://static.crates.io/crates/tauri-plugin-http/tauri-plugin-http-$version.crate" \
  -o "$work/plugin.crate"
printf '%s  %s\n' "$checksum" "$work/plugin.crate" | sha256sum --check
mkdir "$work/plugin"
tar -xzf "$work/plugin.crate" --strip-components=1 -C "$work/plugin"
cp "$work/ca.pem" "$work/plugin/src/"
# The plugin builds a fresh reqwest client for each fetch. Never follow redirects with
# this additional root, even to another port. Keep normal certificate and hostname checks.
source_file="$work/plugin/src/commands.rs"
anchor='            let mut request = builder.build()?.request(method.clone(), url);'
test "$(grep -Fxc "$anchor" "$source_file")" = 1
sed -i '/let mut request = builder.build()?.request(method.clone(), url);/i\
            if matches!(url.origin().ascii_serialization().as_str(),\
                "https://127.0.0.1:16581" | "https://127.0.0.1:16583") {\
                let ca = reqwest::Certificate::from_pem(include_bytes!("ca.pem"))?;\
                builder = builder.add_root_certificate(ca).redirect(Policy::none());\
            }
' "$source_file"
grep -Fq 'builder.add_root_certificate(ca)' "$source_file"
printf '\n[patch.crates-io]\ntauri-plugin-http = { path = "../../../plugin" }\n' >>packages/native/Cargo.toml
# The path dependency keeps the locked version and graph but has no registry metadata.
sed -i '/^name = "tauri-plugin-http"$/,/^dependencies = / { /^source = /d; /^checksum = /d; }' "$lock"
cargo tree --locked --manifest-path packages/native/Cargo.toml -p tauri-plugin-http --depth 0 |
  grep -F "($work/plugin)"
