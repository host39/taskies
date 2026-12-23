# The Tauri apps (`apps/dap`, `apps/apk`, `apps/ios`) and `packages/native` are their own Cargo
# workspace (`packages/native/README.md`): the root targets never build them, since they need
# WebKitGTK, the Android NDK, or Xcode.

.PHONY: desktop apk ipa native-check dev-desktop desktop-window

NATIVE := packages/native

desktop: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/dap tauri build

apk: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/apk tauri android build --debug --apk --target aarch64

# An unsigned .ipa for AltStore, which signs it on the phone's behalf; no Apple developer team.
# `tauri ios init` writes the Xcode project with Tauri's icon, so the app's icons go in after it.
ipa: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	test -d apps/ios/gen/apple || pnpm --filter @taskies/ios tauri ios init --ci --skip-targets-install
	cp apps/ios/icons/ios/*.png apps/ios/gen/apple/Assets.xcassets/AppIcon.appiconset/
	pnpm --filter @taskies/ios tauri ios build --no-sign --ci --target aarch64

native-check:
	mkdir -p apps/web/dist
	cargo fmt --manifest-path $(NATIVE)/Cargo.toml --all -- --check
	cargo clippy --manifest-path $(NATIVE)/Cargo.toml --workspace --all-targets -- -D warnings
	cargo test --manifest-path $(NATIVE)/Cargo.toml --workspace

dev-desktop: wasm
	$(MAKE) --no-print-directory -j 2 dev-web desktop-window

desktop-window:
	pnpm --filter @taskies/dap tauri dev
