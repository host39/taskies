# Live Password Recovery Tests

Run this from the repository root with Chromium, Mailpit and PostgreSQL
binaries on `PATH`. The fixture was verified with PostgreSQL 18.1 and Mailpit
1.34.1. Run as a regular user so `initdb` can create its disposable database.

```sh
cargo build --locked --release -p taskies-api --bin server \
  --no-default-features --features email,smtp,password
make wasm
pnpm --filter @taskies/web build
bash apps/web/tests/support/recovery-server.sh
```

Set `RECOVERY_TEST_API`, `MAILPIT_BIN`, or `CHROME_BIN` to use specific binaries.
The fixture uses loopback ports 5590 to 5594 and creates its own database, mail
inbox and browser session. It releases those resources when it exits. The
expiry case waits just over one minute so it can use the real server policy.

The cases cover mailed codes and links, administrator-issued enrollment links,
explicit submission in a fresh browser, expiry and replay, session revocation,
a new password sign-in, retained MFA and single-use recovery codes, and the two
account encryption modes. Installed native clients follow a separate acceptance
path.
