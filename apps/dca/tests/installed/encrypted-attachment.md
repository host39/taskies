# Installed Linux managed attachment preview

Use the Linux package built with managed Taskies sync and the installed profile harness in
`attachments.py`. Install the package and its existing WebKitGTK test tools, including
`webkit2gtk-driver`, `xvfb`, `xauth`, `xdg-utils`, `dbus`, `gnome-keyring` and `libglib2.0-bin`.

Start a local PostgreSQL server with the credentials in `apps/api/.env.sample`, or supply
the matching `DB_*` environment variables. From the repository root, use the existing
test fixture to migrate a fresh database and run the installed test. The fixture removes
its temporary database and attachment directory afterward.

```sh
bash apps/web/tests/support/taskies-server.sh \
  xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/encrypted_attachment.py /usr/bin/taskies
```

The uploader creates a managed account through Taskies, adds a project and a unique text attachment,
and waits for the API to publish its stored payload. A second profile signs into the same
account without copying the uploader's files or key cache. It verifies the exact decrypted
read-only text. Before opening, during the preview, and after closing, it checks that the reader
has metadata but no attachment blob or plaintext record in native SQLite, no staged handoff
file, and no MIME receipt. This covers the managed account and Taskies' storage paths.
Android's Only My Devices fixture and operating-system temporary storage are separate.
