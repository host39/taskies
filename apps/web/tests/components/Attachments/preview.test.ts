import { expect, test } from "@rstest/core";
import {
  attachmentAction,
  attachmentName,
  canOpenExternally,
} from "@web/components/Attachments/preview";

test("previews the supported types and treats Markdown as plain text", () => {
  for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]) {
    expect(attachmentAction(mime, () => false)).toBe("image");
  }
  expect(attachmentAction("application/pdf", () => false)).toBe("pdf");
  expect(attachmentAction("text/plain", () => false)).toBe("text");
  expect(attachmentAction("text/markdown", () => false)).toBe("text");
});

test("lets only supported media reach the player", () => {
  expect(attachmentAction("audio/mpeg", (kind) => kind === "audio")).toBe("audio");
  expect(attachmentAction("video/mp4", (kind) => kind === "video")).toBe("video");
  expect(attachmentAction("video/mp4", () => false)).toBe("save");
});

test("offers to save active and unknown types without rendering them", () => {
  for (const mime of [
    "text/html",
    "image/svg+xml",
    "application/javascript",
    "application/octet-stream",
  ]) {
    expect(attachmentAction(mime, () => true)).toBe("save");
  }
});

test("the open option requires a matching raster image type and a plain name", () => {
  expect(canOpenExternally("Photo.PNG", "image/png")).toBe(true);
  expect(canOpenExternally("Photo.jpeg", "image/jpeg")).toBe(true);
  expect(canOpenExternally("Photo.png", "application/octet-stream")).toBe(false);
  expect(canOpenExternally("Notes.desktop", "image/png")).toBe(false);
  expect(canOpenExternally("Photo  .png", "image/png")).toBe(false);
  expect(canOpenExternally("Photo\u202e.png", "image/png")).toBe(false);
  expect(attachmentName("Photo  \u202e.png")).toBe("Photo �.png");
});
