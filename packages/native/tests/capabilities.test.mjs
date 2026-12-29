import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../../../", import.meta.url);

const read = (file) => readFileSync(new URL(file, root), "utf8");
const config = (file) => JSON.parse(read(file));

function commandPermissions(app, entry, policy) {
  const handlers = read(`apps/${app}/${entry}`).match(
    /tauri::generate_handler!\[([\s\S]*?)\]\)/
  )?.[1];
  const manifest = read(`apps/${app}/build.rs`).match(
    /const COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/
  )?.[1];
  assert.ok(handlers && manifest, `missing command declarations for ${app}`);
  const invoked = Array.from(handlers.matchAll(/::([a-z][a-z0-9_]*),/g), ([, name]) => name);
  const declared = Array.from(manifest.matchAll(/"([a-z][a-z0-9_]*)"/g), ([, name]) => name);
  assert.ok(invoked.includes("store_load_device"));
  assert.ok(invoked.includes("key_load"));
  assert.deepEqual(invoked.sort(), declared.sort());
  const permits = invoked.map((name) => `allow-${name.replaceAll("_", "-")}`);
  const capability = config(`apps/${app}/capabilities/${policy}.json`);
  assert.deepEqual(capability.windows, ["main"]);
  const appPermissions = capability.permissions.filter(
    (permission) => typeof permission === "string" && permission.startsWith("allow-")
  );
  assert.deepEqual(appPermissions.sort(), permits.sort());
}

test("only the main windows receive native application commands", () => {
  commandPermissions("dca", "src/main.rs", "default");
  commandPermissions("apk", "src/lib.rs", "mobile");
  const capture = config("apps/dca/capabilities/capture.json");
  assert.deepEqual(capture.windows, ["capture"]);
  assert.deepEqual(capture.permissions, ["core:event:default", "core:window:allow-hide"]);
});

test("Android excludes app files from cloud backup and device transfer", () => {
  const resources = "apps/apk/gen/android/app/src/main/res/xml";
  const xml = read(`${resources}/data_extraction_rules.xml`);
  const domains = ["database", "external", "file", "root", "sharedpref"];
  for (const scope of ["cloud-backup", "device-transfer"]) {
    const section = xml.split(`<${scope}>`)[1]?.split(`</${scope}>`)[0];
    assert.ok(section, `missing ${scope} rules`);
    const excluded = Array.from(
      section.matchAll(/<exclude domain="([^"]+)" path="\."\s*\/>/g),
      ([, domain]) => domain
    );
    assert.deepEqual(excluded.sort(), domains);
  }
});

test("Android shares only the attachment cache and WebView camera pictures", () => {
  const resources = "apps/apk/gen/android/app/src/main/res/xml";
  assert.ok(!existsSync(new URL(`${resources}/file_paths.xml`, root)));
  const manifest = read("apps/apk/gen/android/app/src/main/AndroidManifest.xml");
  assert.ok(!manifest.includes("@xml/file_paths"));
  assert.match(
    manifest,
    /android:authorities="\$\{applicationId\}\.fileprovider"[\s\S]*?android:resource="@xml\/webview_capture"/
  );
  assert.match(
    manifest,
    /android:authorities="\$\{applicationId\}\.attachments"[\s\S]*?android:resource="@xml\/attachment_cache"/
  );
  assert.deepEqual(read(`${resources}/webview_capture.xml`).match(/<[a-z-]+-path\b[^>]+>/g), [
    '<external-files-path name="camera_pictures" path="Pictures/" />',
  ]);
  assert.deepEqual(read(`${resources}/attachment_cache.xml`).match(/<[a-z-]*path\b[^>]+>/g), [
    '<cache-path name="opened_attachments" path="opened-attachments/" />',
  ]);
});

test("Android routes sign-in links only to the main activity", () => {
  const manifest = read("apps/apk/gen/android/app/src/main/AndroidManifest.xml");
  const handlers = Array.from(manifest.matchAll(/<activity\s+([^>]*?[^/])>([\s\S]*?)<\/activity>/g))
    .filter(([, , body]) => body.includes('android:scheme="app.taskies"'))
    .map(([, attributes, body]) => {
      assert.match(body, /android:name="android\.intent\.action\.VIEW"/);
      assert.match(body, /android:name="android\.intent\.category\.BROWSABLE"/);
      assert.match(body, /android:name="android\.intent\.category\.DEFAULT"/);
      return attributes.match(/android:name="([^"]+)"/)?.[1];
    });
  assert.deepEqual(handlers, [".MainActivity"]);
  assert.equal(config("apps/apk/tauri.conf.json").plugins?.["deep-link"], undefined);
});
