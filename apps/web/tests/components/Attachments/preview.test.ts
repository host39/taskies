import { expect, test } from "@rstest/core";
import { attachmentAction } from "@web/components/Attachments/preview";

test("previews the supported types and treats Markdown as plain text", () => {
  for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]) {
    expect(attachmentAction(mime, false, () => false)).toBe("image");
  }
  expect(attachmentAction("application/pdf", false, () => false)).toBe("pdf");
  expect(attachmentAction("text/plain", false, () => false)).toBe("text");
  expect(attachmentAction("text/markdown", true, () => false)).toBe("text");
});

test("lets only supported media reach the player", () => {
  expect(attachmentAction("audio/mpeg", false, (kind) => kind === "audio")).toBe("audio");
  expect(attachmentAction("video/mp4", true, (kind) => kind === "video")).toBe("video");
  expect(attachmentAction("video/mp4", true, () => false)).toBe("open");
  expect(attachmentAction("video/mp4", false, () => false)).toBe("download");
});

test("hands active and unknown types off without rendering them", () => {
  for (const mime of [
    "text/html",
    "image/svg+xml",
    "application/javascript",
    "application/octet-stream",
  ]) {
    expect(attachmentAction(mime, true, () => true)).toBe("open");
    expect(attachmentAction(mime, false, () => true)).toBe("download");
  }
});
