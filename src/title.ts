const OPENCODE_FIRST_MESSAGE_RE =
  /^\s*(?:Here is the first message of the conversation:\s*)?<message>([\s\S]*)<\/message>(?:\s*Reply with only the title\.?)?\s*$/i

const OPENCODE_RETITLE_RE =
  /^\s*(?:(?:Here is the conversation so far:\s*)?<conversation>[\s\S]*<\/conversation>|(?:Here is the first message of the conversation:\s*)?<message>[\s\S]*<\/message>)\s*Current title:/i

/**
 * Derives a short local title from OpenCode's `title` hook messages without
 * spending an ACP turn. Unwraps OpenCode's `<message>...</message>` prompt
 * wrapper and returns `""` for re-title prompts so OpenCode skips the model
 * call without overwriting the existing title.
 */
export function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  let hasNonTextUserPart = false
  let hadEmptyWrappedMessage = false
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const raw = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
    if (msg.content.some((p: any) => p?.type !== "text")) hasNonTextUserPart = true
    if (raw.trim()) {
      const firstMatch = OPENCODE_FIRST_MESSAGE_RE.exec(raw)
      if (firstMatch) {
        const text = firstMatch[1].replace(/\s+/g, " ").trim()
        if (text) return text.length > 60 ? `${text.slice(0, 57)}...` : text
        hadEmptyWrappedMessage = true
        continue
      }
      if (OPENCODE_RETITLE_RE.test(raw)) return ""
      const text = raw.replace(/\s+/g, " ").trim()
      if (text) return text.length > 60 ? `${text.slice(0, 57)}...` : text
    }
  }
  // An image- or file-only first message still gets a local title instead of an ACP turn.
  if (hasNonTextUserPart) return "Attachment"
  return hadEmptyWrappedMessage ? "" : undefined
}
