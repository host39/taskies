# The Tauri apps (`apps/dca`, `apps/apk`) and `packages/native` are their own Cargo
# workspace (`packages/native/README.md`): the root targets never build them, since they need
# WebKitGTK or the Android NDK.

.PHONY: desktop apk apk-release native-check dev-desktop desktop-window

NATIVE := packages/native

desktop: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/dca tauri build

apk: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/apk tauri android build --debug --apk --target aarch64

apk-release: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	config="$$(node scripts/android-release-config.mjs)" && \
		pnpm --filter @taskies/apk tauri android build --apk --split-per-abi --target aarch64 --config "$$config"

native-check:
	node --test packages/native/tests/capabilities.test.mjs
	mkdir -p apps/web/dist
	cargo fmt --manifest-path $(NATIVE)/Cargo.toml --all -- --check
	cargo clippy --manifest-path $(NATIVE)/Cargo.toml --workspace --all-targets -- -D warnings
	cargo test --manifest-path $(NATIVE)/Cargo.toml --workspace

dev-desktop: wasm
	$(MAKE) --no-print-directory -j 2 dev-web desktop-window

desktop-window:
	pnpm --filter @taskies/dca tauri dev
