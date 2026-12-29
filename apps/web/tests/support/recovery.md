# Live Password Recovery Tests

Run this from the repository root with Chromium, Mailpit and PostgreSQL
binaries on `PATH`. The fixture was verified with PostgreSQL 18.1 and Mailpit
1.34.1. Run as a regular user so `initdb` can create its disposable database.

```sh
cargo build --locked --release -p taskies-api --bin server \
  --no-default-features --features email,smtp,password,oidc
make wasm
pnpm --filter @taskies/web build
bash apps/web/tests/support/recovery-server.sh
```

Set `RECOVERY_TEST_API`, `MAILPIT_BIN`, or `CHROME_BIN` to use specific binaries.
The fixture uses loopback ports 5590 to 5594 and creates its own database, mail
inbox and browser session. It releases those resources when it exits. The
expiry case waits just over one minute so it can use the real server policy.

Before the selected tests, the fixture starts Taskies with password sign-in
without mail, email alone, and OpenID Connect alone. As in the
[RustInit recovery suite](https://github.com/atb00ker/template-rust-init/blob/1d85d006ac8446d41521b8cb84bec4d22b9119dd/scripts/check-recovery.sh),
each server must report its single method, disable public password recovery,
advertise administrator password enrollment only for password sign-in, and
return HTTP 404 for `POST /api/auth/password/forgot`. The OIDC case checks
the server configuration without signing in to an identity provider. Taskies
checks the unavailable screen separately in `tests/routes/auth/recovery-browser.mjs`.

The remaining cases cover mailed codes and links, administrator-issued
enrollment links, explicit submission in a fresh browser, expiry and replay,
session revocation, a new password sign-in, retained MFA and single-use
recovery codes, the two account encryption modes, and provider throttling
with its retry delay. Run just the throttle case with
`bash apps/web/tests/support/recovery-server.sh -t 'recovery throttling'`.
Installed native clients follow a separate acceptance path.
