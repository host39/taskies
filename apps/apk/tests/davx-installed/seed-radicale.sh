#!/usr/bin/env bash
# Create a disposable task collection on the loopback Radicale test fixture.
set -euo pipefail

case "${1:-}" in
  opentasks|jtx-board) provider=$1 ;;
  *) echo "Select opentasks or jtx-board." >&2; exit 2 ;;
esac
port="${RADICALE_PORT:-5232}"
if ! [[ $port =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
  echo "RADICALE_PORT must be a valid TCP port." >&2
  exit 2
fi
collection="http://127.0.0.1:$port/tester/taskies-$provider/"
request=(curl --silent --show-error --fail-with-body --user tester:tester-pass)

"${request[@]}" --request MKCALENDAR --header 'Content-Type: application/xml' \
  --data-binary @- "$collection" <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set>
    <D:prop>
      <D:displayname>Taskies DAVx Smoke Test</D:displayname>
      <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>
    </D:prop>
  </D:set>
</C:mkcalendar>
XML
printf '%s\r\n' \
  'BEGIN:VCALENDAR' 'VERSION:2.0' 'PRODID:-//Taskies//DAVx Installed Fixture//EN' \
  'BEGIN:VTODO' "UID:taskies-seed-$provider" 'DTSTAMP:20261225T170000Z' \
  'DTSTART:20270107T150000Z' 'DUE:20270107T170000Z' 'RRULE:FREQ=WEEKLY' \
  'SUMMARY:Taskies DAVx Seed Task' 'DESCRIPTION:Fixture notes for the installed provider test.' \
  'END:VTODO' 'END:VCALENDAR' |
  "${request[@]}" --request PUT --header 'Content-Type: text/calendar' \
    --header 'If-None-Match: *' --data-binary @- "${collection}seed.ics"
"${request[@]}" "${collection}seed.ics"
