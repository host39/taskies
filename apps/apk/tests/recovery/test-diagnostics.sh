#!/usr/bin/env bash
# Exercise the hosted runner's output filter without an emulator or private data.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

check() {
  local expected=$1 status=0 output
  output=$(awk -f instrumentation.awk 2>&1) || status=$?
  if [[ -z "$expected" ]]; then
    test "$status" = 0
  else
    test "$status" = 1
  fi
  test "$output" = "$expected"
}

check "" <<'RESULT'
INSTRUMENTATION_STATUS: recovery=restored-task
INSTRUMENTATION_STATUS_CODE: 0
OK (1 test)
INSTRUMENTATION_CODE: -1
RESULT

check "Android recovery stopped at runner (incomplete instrumentation)." <<'RESULT'
INSTRUMENTATION_STATUS: recovery=untrusted
OK (1 test)
INSTRUMENTATION_CODE: -1
RESULT

check "Android recovery stopped at verification-mail (network exception). PasswordRecoveryTest.kt:254" <<'RESULT'
INSTRUMENTATION_STATUS: recovery=launch
INSTRUMENTATION_STATUS: recovery=verification-mail
INSTRUMENTATION_STATUS: recovery=task untrusted
INSTRUMENTATION_STATUS: stack=java.net.SocketException: untrusted
    at app.taskies.PasswordRecoveryTest.mailboxJson(PasswordRecoveryTest.kt:254)
    at app.taskies.PasswordRecoveryTest.readCode(PasswordRecoveryTest.kt:255) untrusted
java.lang.AssertionError: The Android Task Details check timed out: untrusted
INSTRUMENTATION_CODE: -1
RESULT

check "Android recovery stopped at launch (process crash)." <<'RESULT'
INSTRUMENTATION_STATUS: recovery=launch
INSTRUMENTATION_RESULT: shortMsg=Process crashed.
RESULT
