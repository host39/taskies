import { describe, expect, test } from "@rstest/core";
import { pullDistance } from "@web/components/TopBar/PullToSync";

describe("pull to sync", () => {
  test("the pull follows the finger at half speed, up to a limit", () => {
    expect(pullDistance(-20)).toBe(0);
    expect(pullDistance(100)).toBe(50);
    expect(pullDistance(128)).toBe(64);
    expect(pullDistance(1000)).toBe(96);
  });
});
