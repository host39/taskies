import { describe, expect, test } from "@rstest/core";
import { toastLabel } from "@web/components/Toast/toast";

describe("toastLabel", () => {
  test("completions and deletions get a toast; edits do not", () => {
    const undo = (label: string) => ({ label, change: {} });
    expect(toastLabel(undo("Task completed"))).toBe("Task completed");
    expect(toastLabel(undo("Task deleted"))).toBe("Task deleted");
    expect(toastLabel(undo("Backup imported"))).toBe("Backup imported");
    expect(toastLabel(undo("Task updated"))).toBeNull();
    expect(toastLabel(undo("Task added"))).toBeNull();
    expect(toastLabel(undo("Rescheduled to Mon 7 Dec"))).toBe("Rescheduled to Mon 7 Dec");
    expect(toastLabel(null)).toBeNull();
  });
});
