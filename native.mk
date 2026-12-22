# The Tauri apps (`apps/dap`, `apps/apk`, `apps/ios`) and `packages/native` are their own Cargo
# workspace (`packages/native/README.md`): the root targets never build them, since they need
# WebKitGTK, the Android NDK, or Xcode.

.PHONY: native android native-check dev-native native-window

NATIVE := packages/native

native: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/dap tauri build

android: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/apk tauri android build --debug --apk --target aarch64

native-check:
	mkdir -p apps/web/dist
	cargo fmt --manifest-path $(NATIVE)/Cargo.toml --all -- --check
	cargo clippy --manifest-path $(NATIVE)/Cargo.toml --workspace --all-targets -- -D warnings
	cargo test --manifest-path $(NATIVE)/Cargo.toml --workspace

dev-native: wasm
	$(MAKE) --no-print-directory -j 2 dev-web native-window

native-window:
	pnpm --filter @taskies/dap tauri dev
