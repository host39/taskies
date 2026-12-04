import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  canonicalHref,
  confirmPush,
  isStale,
  isTokenInvalid,
  joinHref,
  loadCaldav,
  type Mapping,
  mergePull,
  multigetBody,
  newSyncState,
  parseMultistatus,
  planPush,
  planSync,
  readTask,
  syncBody,
  taskCalendars,
  writeTask,
} from "#ts/caldav";
import { createTask, loadDomain } from "#ts/index";

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadDomain({ module_or_path: await readFile(new URL("taskies_wasm_bg.wasm", pkg)) });
  await loadCaldav({
    module_or_path: await readFile(new URL("taskies_caldav_wasm_bg.wasm", pkg)),
  });
});

const NOW = Date.UTC(2026, 11, 4, 9, 30);

const MAPPING: Mapping = { projectId: "work", zone: "Europe/Berlin", labels: [], now: NOW };

const VTODO = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example//EN",
  "BEGIN:VTODO",
  "UID:remote-1",
  "SUMMARY:Call the plumber",
  "DUE;TZID=America/New_York:20261204T090000",
  "CATEGORIES:Home",
  "LAST-MODIFIED:20261201T100000Z",
  "X-CUSTOM:kept",
  "END:VTODO",
  "END:VCALENDAR",
  "",
].join("\r\n");

const REPORT = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/cal/tasks/remote-1.ics</d:href>
    <d:propstat><d:prop><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:sync-token>t1</d:sync-token>
</d:multistatus>`;

describe("caldav", () => {
  test("reads a VTODO in the user's zone and writes it back unchanged", () => {
    const remote = readTask(VTODO, MAPPING);
    expect(remote.task.id).toBe("remote-1");
    expect(remote.task.due).toEqual({ date: "2026-12-04", time: "15:00:00" });
    expect(remote.labels.map((label) => label.name)).toEqual(["Home"]);
    const mapping = { ...MAPPING, labels: remote.labels };
    expect(writeTask(VTODO, remote.task, mapping)).toBe(VTODO);
    const edited = writeTask(VTODO, { ...remote.task, title: "Call Sam" }, mapping);
    expect(edited).toContain("SUMMARY:Call Sam\r\n");
    expect(edited).toContain("X-CUSTOM:kept\r\n");
  });

  test("builds bodies and reads answers", () => {
    expect(syncBody("t0")).toContain("<d:sync-token>t0</d:sync-token>");
    expect(multigetBody(["/a&b.ics"])).toContain("/a&amp;b.ics");
    const report = parseMultistatus(REPORT);
    expect(report.syncToken).toBe("t1");
    expect(taskCalendars(report)).toEqual([]);
    expect(isTokenInvalid('<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>')).toBe(true);
    expect(canonicalHref("https://x.example/a@b.ics")).toBe("/a%40b.ics");
    expect(joinHref("https://x.example/cal/", "/cal/t.ics")).toBe("https://x.example/cal/t.ics");
    expect(() => parseMultistatus("nope")).toThrow();
  });

  test("plans a pull, merges it, and pushes a local task", () => {
    const state = newSyncState("https://x.example/cal/tasks/");
    expect(isStale(state, "c1")).toBe(true);
    const pull = planSync(state, parseMultistatus(REPORT));
    expect(pull.fetch).toEqual(["/cal/tasks/remote-1.ics"]);
    const pulled = mergePull(
      state,
      pull,
      [
        {
          href: "/cal/tasks/remote-1.ics",
          etag: '"e1"',
          data: VTODO,
          collection: false,
          calendar: false,
          components: [],
          readOnly: false,
        },
      ],
      [],
      [],
      MAPPING
    );
    expect(pulled.tasks.map((task) => task.id)).toEqual(["remote-1"]);
    expect(pulled.state.syncToken).toBe("t1");

    const local = createTask(
      { projectId: "work", title: "New here", notes: "", due: null, order: 1 },
      "local-1",
      NOW
    );
    const push = planPush(pulled.state, [{ taskId: "local-1", task: local }], MAPPING);
    expect(push.requests).toHaveLength(1);
    const [request] = push.requests;
    if (!request) throw new Error("no request");
    expect(request.method).toBe("PUT");
    expect(request.ifNoneMatch).toBe(true);
    expect(request.href).toBe("/cal/tasks/local-1.ics");
    const confirmed = confirmPush(pulled.state, request, '"e2"');
    expect(confirmed.items["/cal/tasks/local-1.ics"]?.etag).toBe('"e2"');
  });
});
