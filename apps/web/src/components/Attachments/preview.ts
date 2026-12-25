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

const handoffExtensions = new Map([
  ["image/png", ["png"]],
  ["image/jpeg", ["jpg", "jpeg"]],
  ["image/gif", ["gif"]],
  ["image/webp", ["webp"]],
]);

const hiddenNameCharacters = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\p{Cc}]/gu;

/** Shows the real suffix, even when the stored name has hidden formatting or wide gaps. */
export function attachmentName(name: string): string {
  return name.replace(hiddenNameCharacters, "�").replace(/\s+/gu, " ").trim();
}

/** The native command independently verifies the name, type and file signature. */
export function canOpenExternally(name: string, mime: string): boolean {
  if (
    name !== attachmentName(name) ||
    new TextEncoder().encode(name).length > 255 ||
    name.startsWith(".") ||
    [...name].some((character) => ["/", "\\", ":"].includes(character))
  )
    return false;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return handoffExtensions.get(mime)?.includes(extension) ?? false;
}

export type Preview = "image" | "pdf" | "text" | "audio" | "video";
export type AttachmentAction = Preview | "save";

export function attachmentAction(
  mime: string,
  canPlay: (kind: "audio" | "video", type: string) => boolean
): AttachmentAction {
  if (images.has(mime)) return "image";
  if (mime === "application/pdf") return "pdf";
  if (text.has(mime)) return "text";
  if (audio.has(mime) && canPlay("audio", mime)) return "audio";
  if (video.has(mime) && canPlay("video", mime)) return "video";
  return "save";
}
