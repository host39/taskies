# The Tauri apps (`apps/dap`, `apps/apk`, `apps/ios`) and `packages/native` are their own Cargo
# workspace (`packages/native/README.md`): the root targets never build them, since they need
# WebKitGTK, the Android NDK, or Xcode.

.PHONY: desktop apk native-check dev-desktop desktop-window

NATIVE := packages/native

desktop: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/dap tauri build

apk: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/apk tauri android build --debug --apk --target aarch64

native-check:
	mkdir -p apps/web/dist
	cargo fmt --manifest-path $(NATIVE)/Cargo.toml --all -- --check
	cargo clippy --manifest-path $(NATIVE)/Cargo.toml --workspace --all-targets -- -D warnings
	cargo test --manifest-path $(NATIVE)/Cargo.toml --workspace

dev-desktop: wasm
	$(MAKE) --no-print-directory -j 2 dev-web desktop-window

desktop-window:
	pnpm --filter @taskies/dap tauri dev
