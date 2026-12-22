.PHONY: help install update update-latest setup dev dev-api dev-web run-api migrate seed migrations contracts wasm tools test test-db test-bruno test-sync test-caldav test-etesync audit native native-check dev-native native-window android lint format type-check boundaries check ci build clean

.DEFAULT_GOAL := help

API_ENV := apps/api/.env.local
WITH_API_ENV := bash scripts/with-env.sh $(API_ENV)
CONTRACTS_TS := packages/contracts/ts/generated
DOMAIN_TS := packages/wasm/ts/generated
# The wasm-bindgen CLI must match the crate version pinned in Cargo.toml.
WASM_BINDGEN := $(shell sed -n 's/^wasm-bindgen = "=\(.*\)"/\1/p' Cargo.toml)

help:
	@echo "Targets:"
	@echo "  install        Install pnpm and Cargo dependencies"
	@echo "  update         Update dependencies within semver ranges"
	@echo "  update-latest  Update pnpm dependencies to latest stable (Cargo: see README)"
	@echo "  setup          Install, copy env, start Postgres, migrate, seed"
	@echo "  dev            Start Postgres, then run API (:3000) + web (:4000)"
	@echo "  dev-api        Start Postgres, then run the API only"
	@echo "  dev-web        Run the web dev server only"
	@echo "  migrate        Apply migrations + readonly grants"
	@echo "  seed           Apply local SQL seed files"
	@echo "  migrations     Scaffold a migration pair (name=<name>)"
	@echo "  contracts      Regenerate TypeScript bindings from the contracts and the domain"
	@echo "  wasm           Build the domain to WebAssembly for the web app"
	@echo "  tools          Install the wasm32 target and the matching wasm-bindgen CLI"
	@echo "  test           Rust and TypeScript unit tests"
	@echo "  test-db        Tests that need Postgres (ignored by default)"
	@echo "  test-bruno     Bruno API tests (starts the API if needed)"
	@echo "  test-sync      Two-device sync tests against this checkout's API on a database of its own (needs Postgres)"
	@echo "  test-caldav    Live CalDAV tests against a server (CALDAV_TEST_URL, _USER, _PASSWORD)"
	@echo "  test-etesync   Live EteSync tests against an Etebase server with open signup (ETESYNC_TEST_URL)"
	@echo "  audit          Dependency advisories, licenses, and sources (needs cargo-deny and the network)"
	@echo "  native         Build the Linux desktop app (.deb, AppImage) into packages/native/target"
	@echo "  native-check   rustfmt, clippy, and tests of the Tauri apps (needs WebKitGTK, apps/dap/README.md)"
	@echo "  android        Build the Android debug APK (needs the Android SDK and NDK, apps/apk/README.md)"
	@echo "  dev-native     Run the desktop app against the web dev server (:4000)"
	@echo "  lint           rustfmt, clippy, Rust import paths, Biome, markdownlint"
	@echo "  format         Auto-fix formatting and lint"
	@echo "  type-check     cargo check + tsc across the workspace"
	@echo "  boundaries     Enforce crate dependency rules"
	@echo "  check          format + lint + type-check + test + boundaries"
	@echo "  ci             check without writes, plus contract drift"
	@echo "  build          Release API binaries + production web bundle"
	@echo "  clean          Wipe build output, dependencies, and the database volume"

install:
	pnpm install
	cargo fetch
	$(MAKE) --no-print-directory wasm

update:
	pnpm update
	cargo update

update-latest:
	pnpm update-latest
	cargo update

setup: install
	cp -n apps/api/.env.sample apps/api/.env.local 2>/dev/null || true
	cp -n apps/web/.env.example apps/web/.env.local 2>/dev/null || true
	pnpm db:start
	$(MAKE) --no-print-directory migrate
	$(MAKE) --no-print-directory seed

dev:
	pnpm db:start
	$(MAKE) --no-print-directory -j 2 run-api dev-web

dev-api:
	pnpm db:start
	$(MAKE) --no-print-directory run-api

dev-web:
	pnpm --filter @taskies/web dev

run-api:
	bash scripts/dev-api.sh

migrate:
	$(WITH_API_ENV) cargo run -q -p taskies-database --bin migrate

seed:
	$(WITH_API_ENV) cargo run -q -p taskies-database --bin seed

migrations:
	bash packages/database/scripts/generate-migration.sh $(name)

contracts:
	rm -rf $(CONTRACTS_TS) $(DOMAIN_TS)
	cargo test -q -p taskies-contracts export_bindings
	TS_RS_EXPORT_DIR=$(CURDIR)/$(DOMAIN_TS) cargo test -q -p taskies-domain --features ts export_bindings
	TS_RS_EXPORT_DIR=$(CURDIR)/$(DOMAIN_TS) cargo test -q -p taskies-backup --features ts export_bindings
	TS_RS_EXPORT_DIR=$(CURDIR)/$(DOMAIN_TS) cargo test -q -p taskies-caldav --features ts export_bindings
	TS_RS_EXPORT_DIR=$(CURDIR)/$(DOMAIN_TS) cargo test -q -p taskies-etesync --features ts export_bindings
	TS_RS_EXPORT_DIR=$(CURDIR)/$(DOMAIN_TS) cargo test -q -p taskies-crypto --features ts export_bindings

wasm:
	pnpm --filter @taskies/wasm build

# The Tauri apps (`apps/dap`, `apps/apk`, `apps/ios`) and `packages/native` are their own Cargo
# workspace (`packages/native/README.md`): the root targets never build them, since they need
# WebKitGTK and other system libraries.
NATIVE := packages/native

native: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/dap tauri build

android: wasm
	TASKIES_NATIVE=1 pnpm --filter @taskies/web build
	pnpm --filter @taskies/apk tauri android build --debug --apk --target aarch64

native-check:
	cargo fmt --manifest-path $(NATIVE)/Cargo.toml --all -- --check
	cargo clippy --manifest-path $(NATIVE)/Cargo.toml --workspace --all-targets -- -D warnings
	cargo test --manifest-path $(NATIVE)/Cargo.toml --workspace

dev-native: wasm
	$(MAKE) --no-print-directory -j 2 dev-web native-window

native-window:
	pnpm --filter @taskies/dap tauri dev

tools:
	rustup target add wasm32-unknown-unknown
	cargo install wasm-bindgen-cli --version $(WASM_BINDGEN) --locked

test: wasm
	cargo test --workspace
	pnpm test

test-db:
	$(WITH_API_ENV) cargo test --workspace -- --ignored --skip write_fixture

test-bruno:
	bash apps/api/tests/support/test-bruno.sh

test-sync: wasm
	bash apps/web/tests/support/taskies-server.sh

test-caldav: wasm
	@test -n "$$CALDAV_TEST_URL" -a -n "$$CALDAV_TEST_USER" -a -n "$$CALDAV_TEST_PASSWORD" || { echo "Set CALDAV_TEST_URL, CALDAV_TEST_USER and CALDAV_TEST_PASSWORD (see docs/sync.md, Testing Against a Server)"; exit 1; }
	pnpm --filter @taskies/web exec rstest run tests/sync/caldav.live.test.ts

test-etesync: wasm
	@test -n "$$ETESYNC_TEST_URL" || { echo "Set ETESYNC_TEST_URL to an Etebase server with open signup, such as docker run -p 3735:3735 etesync/test-server (see docs/sync.md, EteSync)"; exit 1; }
	pnpm --filter @taskies/web exec rstest run tests/sync/etesync.live.test.ts

# The Security workflow runs the same checks; `deny.toml` holds the rules.
audit:
	@command -v cargo-deny >/dev/null || (echo "Install cargo-deny first: cargo install --locked cargo-deny" && false)
	cargo deny --all-features check
	cargo deny --all-features --manifest-path $(NATIVE)/Cargo.toml check
	pnpm audit --prod

lint:
	cargo fmt --all --check
	cargo clippy --workspace --all-targets --all-features -- -D warnings
	bash scripts/lint-rust-imports.sh
	pnpm egress
	pnpm check:all
	pnpm check:markdown

format:
	cargo fmt --all
	pnpm check:fix:all
	pnpm check:markdown:fix

type-check: wasm
	cargo check --workspace --all-targets --all-features
	pnpm type-check

boundaries:
	pnpm boundaries

check: format lint type-check test boundaries

ci: lint type-check test boundaries contracts
	git diff --exit-code -- $(CONTRACTS_TS) $(DOMAIN_TS) || (echo "Run 'make contracts' and commit the result." && false)
	@test -z "$$(git ls-files --others --exclude-standard -- $(CONTRACTS_TS) $(DOMAIN_TS))" || (echo "Untracked bindings: run 'make contracts' and commit." && false)

build:
	cargo build --release -p taskies-api -p taskies-database
	$(MAKE) --no-print-directory wasm
	pnpm --filter @taskies/web build

clean:
	docker compose down -v
	cargo clean
	find . -name node_modules -type d -prune -exec rm -rf {} +
	find . \( -name dist -o -name out -o -name .run \) -type d -prune -exec rm -rf {} +
