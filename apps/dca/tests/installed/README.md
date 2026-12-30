# Installed Linux Smoke Tests

## Local Attachments

Run the [native workflow](../../../../.github/workflows/native.yml) manually with **Test attachment preview and handoff in the installed Linux package** enabled. The Linux job builds and uploads the `.deb` and AppImage in its `linux` artifact, then installs and tests the same `.deb` in WebKitGTK.

```bash
gh workflow run native.yml --ref <reviewed-ref> -f installed_linux_attachments=true
```

On a disposable Ubuntu runner, install the `.deb` and its dependencies or use the executable AppImage. The runner needs Python 3.9 or newer, `webkit2gtk-driver` matching the WebKitGTK runtime, `xvfb`, `xauth`, `dbus`, `gnome-keyring`, `xdg-utils`, and `libglib2.0-bin`. Run the check as a regular user.

```bash
xvfb-run -a python3 apps/dca/tests/installed/attachments.py /usr/bin/taskies --launch-only
xvfb-run -a python3 apps/dca/tests/installed/attachments.py /usr/bin/taskies
```

Replace `/usr/bin/taskies` with the AppImage's absolute path to check that package. The harness lets an AppImage extract itself without FUSE. It starts WebKitWebDriver on loopback in a private D-Bus session and gives Taskies a disposable XDG profile with its own unlocked Secret Service. The profile and keyring are discarded after the test. It does not need a Taskies server.

The test creates a local task and attaches ordinary text, a valid PNG, and a synthetic two-page PDF. It verifies the text and PNG previews, then checks that both PDF pages paint their distinct colors, that zoom enlarges the second page on screen, and that the PDF preview closes. The PNG fallback check dispatches an image error event without changing the PNG bytes. Closing the fallback leaves the file alone. Selecting **Open in Another App** must pass the original bytes to the temporary PNG MIME handler exactly once, through the private cache. The test removes the profile and handler on exit.

This covers the packaged UI and native handoff for a local attachment. Server delivery and the contents of the preview are separate checks. If the launcher works but WebKit cannot automate the file input, follow the same steps manually with the ordinary files through **Add Attachment**. A valid PNG opens inside Taskies on the normal preview path. The external action appears only in the fallback.

## Server-Sourced Attachment

The opt-in `installed_linux_webdav_attachment` run uses the same packaged app and the authenticated, pinned WsgiDAV fixture. One disposable profile uploads an inert PNG named `fixture.desktop` and waits for its metadata and bytes on the server. A fresh profile connects to the same account and verifies that the synced attachment offers only **Save File**. Dismissing the dialog must leave no handoff or staged file.

```bash
gh workflow run native.yml --ref BRANCH -f installed_linux_webdav_attachment=true
```

## OpenID Connect

Run the [native workflow](../../../../.github/workflows/native.yml) on a reviewed branch with `installed_linux_oidc` enabled. The check installs that run's Linux package on a disposable Ubuntu runner. To run it on a fresh machine with Docker, Rust and Google Chrome, build the package with `make desktop` and run the following command from the repository root.

```bash
bash apps/dca/tests/installed/run-oidc.sh
```

The check uses loopback ports 16580–16583 for two Taskies APIs and two Dex issuers. Each issuer has its own public client and uses Dex's built-in `mockCallback` connector for the fictional user Kilgore Trout. Dex issues signed ID tokens and requires PKCE with S256. The private desktop profile opens Chrome in headless mode through the system URL handler. Chrome follows the redirect to the installed app's own random loopback port.

The test checks the displayed provider address, the issuer and client opened by the app, and the identity and server shown after each sign-in. It signs out of the first account and signs back in. It then creates one project per account and checks that each ID reached only its own disposable database. The test removes the profiles, providers and PostgreSQL container on exit.

The separate [Installed Authelia workflow](../../../api/tests/authelia/README.md#installed-linux-and-android) runs the same test with two HTTPS issuers and a private test CA.

## Password Recovery by Email Code

On a disposable Ubuntu runner with Docker, Rust and the desktop build prerequisites, run `make desktop` and then run the following command from the repository root. The script installs the built `.deb` and WebKitGTK driver. Use a machine with no existing Taskies installation and loopback port 16584 free.

```bash
bash apps/dca/tests/installed/run-recovery.sh
```

The check starts Taskies with password and email sign-in, a disposable PostgreSQL database and a Mailpit inbox. The first profile verifies an email address and syncs a project and task with notes. The second profile recovers the account by code, checks the guidance for server-managed encryption and verifies that the old password fails. A third profile signs in with the new password and reads the original project, task and notes. The check removes the profiles, API state and containers on exit.

The [live web recovery suite](../../../web/tests/support/recovery.md) also covers links, two-factor sign-in and device-only vaults.
