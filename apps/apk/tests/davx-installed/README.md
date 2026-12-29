# Installed DAVx⁵ Round Trip

Use a fresh Android API 35 x86-64 emulator with a disposable copy of Taskies. Run the entire sequence once with OpenTasks and once with jtx Board. Use a fresh emulator for each provider so DAVx⁵ presents only the provider being tested.

## Hosted Preflight

This opt-in run requires the hashed DAV fixture requirements from PR #324. In **Desktop and mobile apps**, enable **Run the installed DAVx⁵ preflight with OpenTasks and jtx Board**. It uses the x86-64 APK built by the successful Android job in the same run and tests each provider on a separate fresh API 35 x86-64 emulator. A successful job verifies the installed APK versions, fetches the Radicale seed from inside Android, and opens the official DAVx⁵ login activity. Use the job artifacts to inspect the fixture, launch output, and login screenshot.

The existing workflow can also be dispatched on the feature ref.

```bash
gh workflow run native.yml --ref "$branch" -f installed_davx5_preflight=true
```

This preflight stops before accepting the DAVx⁵ account. Run the device checks below to verify the permissions, collection selection, and Taskies-to-server round trip.

## Hosted Native Bridge Round Trip

Enable **Verify a task round trip through installed DAVx⁵ providers** in **Desktop and mobile apps** to run the preflight and native bridge checks. The test uses an isolated Android emulator and grants fixture permissions through the Android test shell. It creates the disposable account and enables the seeded collection using DAVx⁵'s normal screens. The installed Taskies test package uses the app's native bridge to import the seeded task, create one task without duplicating it on retry, read a separate CalDAV client's edit, and delete the created task. The fixture also revokes Taskies’ Android provider permissions and checks that the bridge reports denial and the CalDAV collection stays unchanged. It restores permission before continuing the round trip. The server must retain the original seed.

```bash
gh workflow run native.yml --ref "$branch" -f installed_davx5_roundtrip=true
```

The bridge test does not drive Taskies' account picker, task editor or completion UI. Use the manual device sequence below for those paths and for permission prompts.

## Prepare

Build the app through Tauri and start the existing disposable CalDAV fixture in its own terminal.

```bash
make wasm
TASKIES_NATIVE=1 pnpm --filter @taskies/web build
pnpm --filter @taskies/apk tauri android build --debug --apk --split-per-abi --target x86_64
```

```bash
python3 -m venv /tmp/rad
/tmp/rad/bin/pip install --require-hashes --only-binary=:all: \
  -r apps/web/tests/support/requirements-dav.txt
bash apps/web/tests/support/caldav-servers.sh
```

From another terminal, download pinned provider releases and verify every APK against its publisher's SHA-256 digest. The helper uses the DAVx⁵ and jtx Board release metadata and the F-Droid signed repository index for OpenTasks.

```bash
davx_apks=$(bash apps/apk/tests/davx-installed/prepare.sh "${TMPDIR:-/tmp}")
```

Set `ANDROID_SERIAL` to the fresh emulator shown by `adb devices`. Check the serial and ABI before installing. Choose `opentasks` or `jtx-board` for `davx_provider`.

```bash
test -n "$ANDROID_SERIAL"
test "$(adb -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')" = 1
test "$(adb -s "$ANDROID_SERIAL" shell getprop ro.product.cpu.abi | tr -d '\r')" = x86_64
adb -s "$ANDROID_SERIAL" install "$davx_apks/davx5.apk"
adb -s "$ANDROID_SERIAL" install "$davx_apks/$davx_provider.apk"
taskies_apk=$(find apps/apk/gen/android/app/build/outputs/apk/x86_64/debug -type f -name '*.apk')
adb -s "$ANDROID_SERIAL" install "$taskies_apk"
```

Create a separate VTODO collection and seed one benign task on the fixture server.

```bash
bash apps/apk/tests/davx-installed/seed-radicale.sh "$davx_provider"
davx_url="http://127.0.0.1:5232/tester/taskies-$davx_provider/"
```

DAVx⁵ exposes an exported login activity. Forward the test device’s loopback port to the disposable Radicale server and prefill the login.

```bash
adb -s "$ANDROID_SERIAL" reverse tcp:5232 tcp:5232
adb -s "$ANDROID_SERIAL" shell am start -W \
  -n at.bitfire.davdroid/at.bitfire.davdroid.ui.setup.LoginActivity \
  -d http://127.0.0.1:5232/tester/ --es username tester --es password tester-pass
```

## Verify

1. Finish signing in to DAVx⁵. Allow access to the installed provider, select the VTODO collection, and sync. Check that the provider shows the new list.
2. In Taskies, open **Settings → Accounts → Add Account → DAVx⁵**. Grant access and link **Taskies DAVx Smoke Test**. When using jtx Board, pick the disposable DAVx⁵ account in the Android account chooser.
3. Create a task named **DAVx Smoke Test** with a two-line note, a due date, and weekly recurrence. Sync Taskies, then select **Sync Now** in DAVx⁵. Request a depth-one `PROPFIND` against `$davx_url`. GET the resource URL from its response. Verify exactly one matching task beyond the seed, with the intended `SUMMARY`, `DESCRIPTION`, `DUE`, and `RRULE` on the server.
4. Save the resource ETag from its GET response. As an independent client, edit just the note in that same calendar object and PUT it back using `If-Match: <etag>` and `Content-Type: text/calendar`. Reopen the linked list after DAVx⁵ and Taskies sync. Verify the changed note and the original title, due date, and rule. Verify no second resource was created.
5. Complete one occurrence in Taskies and sync both apps. Verify the task advanced to the next date and its server resource kept the same UID and rule. Delete the disposable task in Taskies, sync both apps, and verify GET returns 404.
6. Create another task in the test list. Revoke Taskies' provider permissions on the test emulator before making a pending edit. Sync Taskies and verify the error and edit remain visible. Regrant access through Android Settings and sync both apps. Verify the pending edit reaches the original server resource once.

On the test emulator, revoke only the permissions for the active provider.

```bash
# OpenTasks
adb -s "$ANDROID_SERIAL" shell pm revoke app.taskies org.dmfs.permission.READ_TASKS
adb -s "$ANDROID_SERIAL" shell pm revoke app.taskies org.dmfs.permission.WRITE_TASKS

# jtx Board
adb -s "$ANDROID_SERIAL" shell pm revoke app.taskies at.techbee.jtx.permission.READ
adb -s "$ANDROID_SERIAL" shell pm revoke app.taskies at.techbee.jtx.permission.WRITE
```

Capture the APK versions, Android API level, and the server's task fields before and after each operation. Keep only disposable fixture data in the evidence. The SQLite provider tests under `apps/apk/tests/android` cover retry and stale-write cases separately. This sequence tests the installed apps and server together.
