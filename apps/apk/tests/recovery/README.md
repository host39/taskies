# Installed Android Password Recovery

Select `installed_android_recovery` in the [native workflow](../../../../.github/workflows/native.yml) on the revision to verify. It uses the Android 35 emulator at phone width and the matching x86-64 debug and instrumentation APKs from the regular Android job. The app talks to a disposable Taskies API using real RSAuth, PostgreSQL and SMTP. The test only reaches those services through emulator loopback forwards.

The first profile registers the account, verifies its email and publishes a task with unique notes. The runner checks the task id in PostgreSQL, clears app storage and starts a fresh profile. That profile recovers the account with the emailed code, checks that the old password is rejected, signs in with the new password and opens the original task and notes. The runner checks that the same server task still exists. Recovery codes and credentials stay in disposable private state and are absent from test output.

This covers emailed codes with the default server-readable vault. Clean-browser links, administrator recovery and device-only vault recovery have separate [web checks](../../../web/tests/support/recovery.md).
