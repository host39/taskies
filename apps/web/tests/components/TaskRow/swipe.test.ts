import { describe, expect, test } from "@rstest/core";
import { reach, swipeAction } from "@web/components/TaskRow/swipe";

describe("task row swipe", () => {
  test("needs 35% of a narrow row and at most 120 pixels", () => {
    expect(reach(200)).toBe(70);
    expect(reach(390)).toBe(120);
    expect(reach(1200)).toBe(120);
  });

  test("completes to the right and schedules to the left once far enough", () => {
    expect(swipeAction(130, 390)).toBe("complete");
    expect(swipeAction(-130, 390)).toBe("schedule");
    expect(swipeAction(120, 390)).toBe("complete");
  });

  test("does nothing for a short swipe", () => {
    expect(swipeAction(119, 390)).toBeNull();
    expect(swipeAction(-60, 390)).toBeNull();
    expect(swipeAction(0, 390)).toBeNull();
  });
});
