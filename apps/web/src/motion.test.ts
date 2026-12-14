import { afterEach, describe, expect, test } from "@rstest/core";
import { reducedMotion, scrollBehavior } from "@web/motion";

const original = globalThis.matchMedia;

function prefer(reduce: boolean) {
  globalThis.matchMedia = ((query: string) => ({
    matches: reduce && query === "(prefers-reduced-motion: reduce)",
  })) as typeof globalThis.matchMedia;
}

describe("reduced motion", () => {
  afterEach(() => {
    globalThis.matchMedia = original;
  });

  test("scrolls smoothly by default", () => {
    prefer(false);
    expect(reducedMotion()).toBe(false);
    expect(scrollBehavior()).toBe("smooth");
  });

  test("jumps at once when the system asks for less motion", () => {
    prefer(true);
    expect(reducedMotion()).toBe(true);
    expect(scrollBehavior()).toBe("auto");
  });
});
