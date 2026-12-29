# Never echo runner output. Even assertion messages can contain private fixture values.
BEGIN { step = "runner"; reason = "incomplete instrumentation" }
/^INSTRUMENTATION_STATUS: recovery=(fixture|launch|server|registration|email-request|verification-form|verification-mail|email-confirmation|project|task|upload-drawer|upload-sync|upload-account|recovery-request|recovery-mail|password-reset|old-password|new-password|restored-task)$/ {
  step = substr($0, index($0, "=") + 1)
}
/^INSTRUMENTATION_STATUS: stack=/ {
  reason = "test exception"
  if (/stack=java\.lang\.AssertionError: The Android Task Details check timed out:/) reason = "UI timeout"
  if (/stack=java\.lang\.AssertionError: The installed WebView did not respond$/) reason = "WebView timeout"
  if (/stack=java\.lang\.AssertionError: The matching verification or recovery email did not arrive$/) reason = "mail timeout"
  if (/stack=java\.lang\.SecurityException:/) reason = "security exception"
  if (/stack=java\.lang\.IllegalStateException:/) reason = "invalid state"
  if (/stack=java\.io\./) reason = "I/O exception"
  if (/stack=java\.net\./) reason = "network exception"
  if (/stack=org\.json\.JSONException:/) reason = "mailbox JSON exception"
}
/^INSTRUMENTATION_RESULT: shortMsg=Process crashed\.$/ { reason = "process crash" }
/^[[:space:]]+at app\.taskies\.PasswordRecoveryTest/ && match($0, /PasswordRecoveryTest\.kt:[0-9][0-9]?[0-9]?[0-9]?\)$/) {
  site = substr($0, RSTART, RLENGTH - 1)
  if (count < 3 && !seen[site]++) locations = locations " " site
  count++
}
$0 == "OK (1 test)" { passed = 1 }
$0 == "INSTRUMENTATION_STATUS_CODE: 0" { completed = 1 }
$0 == "INSTRUMENTATION_CODE: -1" { finished = 1 }
END {
  if (passed && completed && finished) exit 0
  print "Android recovery stopped at " step " (" reason ")." locations > "/dev/stderr"
  exit 1
}
