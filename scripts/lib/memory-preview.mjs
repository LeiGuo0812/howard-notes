// The home preview is plain text. Cards retain their original Markdown in the
// memory view; neither source content nor attachment URLs are copied to the shell.
export function memoryPreviewText(value) {
  return String(value || "")
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, " ")
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s*(?:#{1,6}\s+|[-*>]\s+|\d+\.\s+)/gm, "")
    .replace(/(^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_/.-]*/gu, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220)
}
