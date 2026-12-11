import {
  buildTextOnlyHandoffPromptBlocks,
  sanitizeForAcpModel,
  TEXT_ONLY_HANDOFF_MAX_CHARS,
  TEXT_ONLY_HANDOFF_SUMMARY_CAP,
} from "./src/history-sanitizer.ts"

const summaryBody = "## 1. Primary Request\nProject alpha ref-01\n## 8. Current Work\nPushed to main"

function msg(role: string, parts: any[]) {
  return { role, content: parts } as any
}

function textOf(blocks: any[]): string {
  return blocks.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n")
}

let failures = 0
function check(name: string, cond: boolean, detail?: string) {
  if (!cond) {
    failures += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  } else {
    console.log(`ok   ${name}`)
  }
}

// 1) summary is pinned even when recent text blows the 16k default budget
{
  const prompt: any[] = [
    msg("user", [{ type: "text", text: "[Prior conversation summary]\n" + summaryBody }]),
    ...Array.from({ length: 40 }, (_, i) =>
      msg(i % 2 === 0 ? "user" : "assistant", [
        { type: "text", text: `old-${i} ` + "x".repeat(1200) },
      ]),
    ),
    msg("user", [{ type: "text", text: "continue" }]),
  ]
  const blocks = buildTextOnlyHandoffPromptBlocks(prompt)
  const text = textOf(blocks)
  const historyBlock = blocks[0].type === "text" ? blocks[0].text : ""
  check("summary survives budget pressure", text.includes("Project alpha ref-01"))
  check("summary header present", text.includes("Earlier conversation summary"))
  check("latest prompt kept last", blocks[blocks.length - 1].type === "text" && blocks[blocks.length - 1].text === "continue")
  check("history block strictly within default 16k budget", historyBlock.length <= TEXT_ONLY_HANDOFF_MAX_CHARS, `len=${historyBlock.length}`)
  check("summary not duplicated as historical user", !text.includes("[Historical user]: [Prior conversation summary]"))
  check("recent turns kept", text.includes("old-39"))
}

// 2) no summary: unchanged newest-first behavior
{
  const prompt: any[] = [
    msg("user", [{ type: "text", text: "first message" }]),
    msg("assistant", [{ type: "text", text: "first reply" }]),
    msg("user", [{ type: "text", text: "second message" }]),
  ]
  const text = textOf(buildTextOnlyHandoffPromptBlocks(prompt))
  check("no-summary keeps history", text.includes("[Historical user]: first message") && text.includes("[Historical assistant]: first reply"))
  check("no-summary has no summary header", !text.includes("Earlier conversation summary"))
}

// 3) oversized summary is capped within maxChars
{
  const prompt: any[] = [
    msg("user", [{ type: "text", text: "[Prior conversation summary]\n" + "y".repeat(40_000) }]),
    msg("user", [{ type: "text", text: "continue" }]),
  ]
  const blocks = buildTextOnlyHandoffPromptBlocks(prompt)
  const historyBlock = blocks[0].type === "text" ? blocks[0].text : ""
  check("oversized summary truncated", historyBlock.includes("[truncated]"))
  check("summary block strictly within default budget", historyBlock.length <= TEXT_ONLY_HANDOFF_MAX_CHARS, `len=${historyBlock.length}`)
  check("cap constant sane", TEXT_ONLY_HANDOFF_SUMMARY_CAP === 24_000)
}

// 4) tool digest carries evidence and respects strict toolCallId + unsafe line stripping
{
  const prompt: any[] = [
    msg("user", [{ type: "text", text: "update docs" }]),
    msg("assistant", [
      { type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "git push origin main" } },
      { type: "tool-call", toolCallId: "c2", toolName: "edit", input: { filePath: "/tmp/doc.md" } },
      { type: "tool-call", toolCallId: "u1", toolName: "session_move", input: { target: "x" } },
    ]),
    msg("tool", [
      { type: "tool-result", toolCallId: "c_orphan", output: { type: "text", value: "ORPHAN" } },
      { type: "tool-result", toolCallId: "c2", output: { type: "text", value: "applied 3 hunks" } },
      { type: "tool-result", toolCallId: "c1", output: { type: "text", value: "pushed\ntools.opencode.secret()" } },
    ]),
    msg("user", [{ type: "text", text: "continue" }]),
  ]
  const text = textOf(buildTextOnlyHandoffPromptBlocks(prompt))
  check("digest header present", text.includes("[Recent tool activity"))
  check("digest keeps command + path", text.includes("git push origin main") && text.includes("/tmp/doc.md"))
  check("digest keeps matched outputs", text.includes("- bash: git push origin main\n  → pushed") && text.includes("- edit: /tmp/doc.md\n  → applied 3 hunks"))
  check("digest ignores orphan results and strips unsafe lines", !text.includes("ORPHAN") && !text.includes("session_move") && !text.includes("tools.opencode."))
}

// 5) sanitizeForAcpModel preserves summary boundaries across adjacent text parts
{
  const messages: any[] = [
    msg("user", [
      { type: "text", text: "lead" },
      { type: "compaction", text: "REAL_SUMMARY" },
      { type: "text", text: "trail" },
    ]),
    msg("user", [{ type: "text", text: "continue" }]),
  ]
  sanitizeForAcpModel(messages)
  const text = textOf(buildTextOnlyHandoffPromptBlocks(messages))
  check("compaction preserved with adjacent text", text.includes("REAL_SUMMARY") && text.includes("lead") && text.includes("trail"))
}

// 6) no prior history at all
{
  const prompt: any[] = [msg("user", [{ type: "text", text: "hello" }])]
  const blocks = buildTextOnlyHandoffPromptBlocks(prompt)
  check("first turn sends only prompt", blocks.length === 1 && blocks[0].text === "hello")
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
