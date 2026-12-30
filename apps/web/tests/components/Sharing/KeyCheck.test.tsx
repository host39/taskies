import { describe, expect, test } from "@rstest/core";
import type { Account } from "@taskies/wasm";
import type { Familiarity, KeyNotice } from "@taskies/wasm/crypto";
import { KeyCheck } from "@web/components/Sharing/KeyCheck";
import { KeyNotices } from "@web/components/Sharing/KeyNotices";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { Sharing } from "@web/sync/shares";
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
  test("only marking a new code as compared requires the checkbox", () => {
    const html = check("new");
    expect(html).toContain("00000 11111 22222 33333 44444 55555");
    expect(html).not.toContain('role="alert"');
    expect(html).toMatch(/<button type="submit"[^>]*disabled/);
  });

  test("a changed key warns, and needs the comparison", () => {
    const html = check("changed");
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/<button type="submit"[^>]*disabled/);
  });
});

describe("personal sharing notices", () => {
  const account = {
    id: "local",
    name: "Home",
    state: {
      shares: {
        list: { owner: "owner", ownerName: "Robin", role: "editor" },
      },
    },
  } as Account;
  const client = new Sharing("https://tasks.example.com", "token");
  const code = "00000 11111 22222 33333 44444 55555";
  const render = (change: KeyNotice["change"], held = false, additional?: KeyNotice["change"]) =>
    renderToString(
      <UiContext.Provider value={{} as Ui}>
        <KeyNotices
          account={account}
          notices={[
            { account: "owner", code, change, held },
            ...(additional ? [{ account: "owner", code, change: additional, held }] : []),
          ]}
          invitations={[]}
          client={client}
        />
      </UiContext.Provider>
    );

  test("a held key shows the person and code and cannot be dismissed", () => {
    const html = render("not_confirmed", true);
    expect(html).toContain("Robin");
    expect(html).toContain(code);
    expect(html).toContain("did not confirm");
    expect(html).toContain("Compare Code");
    expect(html).not.toContain("Dismiss");
  });

  test("a confirmed change and a change of server access have different notices", () => {
    const confirmed = render("end_to_end");
    expect(confirmed).toContain("earlier key confirmed");
    expect(confirmed).toContain("Dismiss");
    expect(render("server_can_open")).toContain("server can now read");
  });

  test("shows the access warning alongside a held key with a separate dismissal", () => {
    const html = render("not_confirmed", true, "server_can_open");
    expect(html).toContain("did not confirm");
    expect(html).toContain("server can now read");
    expect(html).toContain("Sharing is paused");
    expect(html).toContain("Dismiss Access Notice");
    expect(html.match(/Compare Code/g)).toHaveLength(1);
  });
});
