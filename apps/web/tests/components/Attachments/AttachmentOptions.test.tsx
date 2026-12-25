import { expect, test } from "@rstest/core";
import { AttachmentOptions } from "@web/components/Attachments/AttachmentOptions";
import { renderToString } from "react-dom/server";

const actions = { onOpen: () => undefined, onSave: () => undefined };

test("an unsupported file shows its name and type with a save action only", () => {
  const html = renderToString(
    <AttachmentOptions
      name="Shared Notes.desktop"
      type="application/octet-stream"
      native
      failed={false}
      opening={false}
      {...actions}
    />
  );
  expect(html).toContain("Shared Notes.desktop");
  expect(html).toContain("application/octet-stream");
  expect(html).toContain("Save File");
  expect(html).not.toContain("Open in Another App");
});

test("a failed raster preview asks for a choice instead of dispatching either action", () => {
  const onOpen = () => {
    throw new Error("opened without consent");
  };
  const onSave = () => {
    throw new Error("saved without consent");
  };
  const html = renderToString(
    <AttachmentOptions
      name="Picture.jpg"
      type="image/jpeg"
      native
      failed
      opening={false}
      onOpen={onOpen}
      onSave={onSave}
    />
  );
  expect(html).toContain("Preview Unavailable");
  expect(html).toContain("image/jpeg");
  expect(html).toContain("Open in Another App");
  expect(html).toContain("Save File");
});
