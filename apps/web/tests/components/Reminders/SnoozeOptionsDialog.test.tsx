import { expect, rstest, test } from "@rstest/core";
import { SnoozeOptionsDialog } from "@web/components/Reminders/SnoozeOptionsDialog";
import { renderToString } from "react-dom/server";

test("the snooze dialog shows the selected task and each available choice", () => {
  const onChoose = rstest.fn(async () => undefined);
  const onClose = rstest.fn();
  const title = "Water the plants";
  const request = { taskId: "garden", occurrence: "2026-12-10T09:00:00" };
  const rendered = renderToString(
    <SnoozeOptionsDialog request={request} title={title} onChoose={onChoose} onClose={onClose} />
  );

  expect(rendered).toContain('aria-label="Snooze Options"');
  expect(rendered).toContain(title);
  expect(rendered).toContain(">1 Hour</button>");
  expect(rendered).toContain('aria-label="Tomorrow at Your Reminder Time"');
  expect(rendered).toContain("Custom Date and Time");
  expect(rendered).toContain('type="datetime-local"');
  expect(rendered).toContain('data-autofocus="true">Cancel');
  expect(rendered).toMatch(/type="submit"[^>]* disabled="">Snooze/);
  expect(onChoose).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  const closed = renderToString(
    <SnoozeOptionsDialog request={null} title={title} onChoose={onChoose} onClose={onClose} />
  );
  expect(closed).not.toContain(title);
  expect(closed).not.toContain("Custom Date and Time");
});
