// The question whether a person's key is theirs, before a list is encrypted for them.

import { describe, expect, test } from "@rstest/core";
import type { Familiarity } from "@taskies/wasm/crypto";
import { KeyCheck } from "@web/components/Sharing/KeyCheck";
import { renderToString } from "react-dom/server";

function check(familiarity: Familiarity): string {
  const key = { scheme: "", encryption: "", signing: "" };
  const code = "00000 11111 22222 33333 44444 55555";
  return renderToString(
    <KeyCheck
      name="Robin"
      person={{ id: "u1", key, code, familiarity }}
      confirm="Share with Robin"
      busy={false}
      onAccept={() => undefined}
    />
  );
}

describe("checking a person's key", () => {
  test("a new key shows its code and may be accepted without comparing", () => {
    const html = check("new");
    expect(html).toContain("00000 11111 22222 33333 44444 55555");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("disabled");
  });

  test("a changed key warns, and needs the comparison", () => {
    const html = check("changed");
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/<button type="submit"[^>]*disabled/);
  });
});
