const images = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const audio = new Set([
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/flac",
]);
const video = new Set(["video/mp4", "video/webm", "video/ogg", "video/quicktime"]);
const text = new Set(["text/plain", "text/markdown", "text/x-markdown"]);

export type Preview = "image" | "pdf" | "text" | "audio" | "video";
export type AttachmentAction = Preview | "open" | "download";

export function attachmentAction(
  mime: string,
  native: boolean,
  canPlay: (kind: "audio" | "video", type: string) => boolean
): AttachmentAction {
  if (images.has(mime)) return "image";
  if (mime === "application/pdf") return "pdf";
  if (text.has(mime)) return "text";
  if (audio.has(mime) && canPlay("audio", mime)) return "audio";
  if (video.has(mime) && canPlay("video", mime)) return "video";
  return native ? "open" : "download";
}
