// Popovers and menus: next to their trigger on wide screens, a sheet from the bottom on a phone,
// with a 44px trigger on touch screens.

import { describe, expect, test } from "@rstest/core";
import { Menu } from "@web/components/Menu/Menu";
import { Popover, popoverClass } from "@web/components/Popover/Popover";
import { renderToString } from "react-dom/server";

describe("popover", () => {
  test("keeps the caller's size next to its trigger on a wide screen", () => {
    expect(popoverClass(false, "w-64 py-1")).toBe("popover w-64 py-1");
    expect(popoverClass(false)).toBe("popover");
  });

  test("becomes a full-width sheet on a phone, dropping the caller's size", () => {
    expect(popoverClass(true, "w-64 py-1")).toBe("popover popover-sheet");
  });

  test("renders closed, wired to its trigger, as a wide screen without a browser", () => {
    const html = renderToString(
      <Popover
        label="Example options"
        className="w-64"
        trigger={(props) => (
          <button type="button" {...props}>
            Open
          </button>
        )}
      >
        {() => <p>Inside</p>}
      </Popover>
    );
    expect(html).toContain('popover="auto"');
    expect(html).toContain('class="popover w-64"');
    expect(html).toContain('aria-label="Example options"');
    expect(html).not.toContain("Inside");
  });
});

describe("menu", () => {
  test("its trigger takes a 44px target on touch screens without growing its row", () => {
    const html = renderToString(
      <Menu label="Options for widgets" items={[{ label: "Delete", onSelect: () => undefined }]} />
    );
    expect(html).toContain('aria-label="Options for widgets"');
    expect(html).toContain("pointer-coarse:size-11");
    expect(html).toContain("pointer-coarse:-m-2");
  });
});
