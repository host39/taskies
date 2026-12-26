# Installed Linux Attachment Smoke Test

Run the [native workflow](../../../../.github/workflows/native.yml) manually with **Test attachment preview and handoff in the installed Linux package** enabled. The Linux job builds and uploads the `.deb` and AppImage in its `linux` artifact, then installs and tests the same `.deb` in WebKitGTK.

```bash
gh workflow run native.yml --ref <reviewed-ref> -f installed_linux_attachments=true
```

On a disposable Ubuntu runner, install the `.deb` and its dependencies or use the executable AppImage. The runner needs Python 3.9 or newer, `webkit2gtk-driver` matching the WebKitGTK runtime, `xvfb`, `xauth`, `dbus`, `xdg-utils`, and `libglib2.0-bin`. Run the check as a regular user.

```bash
xvfb-run -a python3 apps/dca/tests/installed/attachments.py /usr/bin/taskies --launch-only
xvfb-run -a python3 apps/dca/tests/installed/attachments.py /usr/bin/taskies
```

Replace `/usr/bin/taskies` with the AppImage's absolute path to check that package. The harness lets an AppImage extract itself without FUSE. It starts WebKitWebDriver on loopback in a private D-Bus session and gives Taskies a disposable XDG profile. It does not need a Taskies server.

The test creates a local task and attaches ordinary text, a valid PNG, and a synthetic two-page PDF. It verifies the text and PNG previews, then checks that both PDF pages paint their distinct colors, that zoom enlarges the second page on screen, and that the PDF preview closes. The PNG fallback check dispatches an image error event without changing the PNG bytes. Closing the fallback leaves the file alone. Selecting **Open in Another App** must pass the original bytes to the temporary PNG MIME handler exactly once, through the private cache. The test removes the profile and handler on exit.

This covers the packaged UI and native handoff for a local attachment. Server delivery and the contents of the preview are separate checks. If the launcher works but WebKit cannot automate the file input, follow the same steps manually with the ordinary files through **Add Attachment**. A valid PNG opens inside Taskies on the normal preview path. The external action appears only in the fallback.

## Server-Sourced Attachment

The opt-in `installed_linux_webdav_attachment` run uses the same packaged app and the authenticated, pinned WsgiDAV fixture. One disposable profile uploads an inert PNG named `fixture.desktop` and waits for its metadata and bytes on the server. A fresh profile connects to the same account and verifies that the synced attachment offers only **Save File**. Dismissing the dialog must leave no handoff or staged file.

```bash
gh workflow run native.yml --ref BRANCH -f installed_linux_webdav_attachment=true
```
