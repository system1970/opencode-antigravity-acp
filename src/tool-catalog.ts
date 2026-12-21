import { ACP_PROVIDER_ID } from "./history-sanitizer.js"
import type { McpToolDescriptor } from "./mcp-relay.js"
import { SHELL_DESCRIPTION, type ShellBridge } from "./shell-bridge.js"

export const OPENCODE_QUESTION_TOOL = "question"

const NATIVE_SHADOWED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "bash",
  "shell",
  "grep",
  "glob",
  "ls",
  "list",
  // agy's own ask_question is bridged to this tool, so don't offer it twice.
  OPENCODE_QUESTION_TOOL,
])

export interface ToolContext {
  readonly systemText: string
  readonly agent: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
}

export interface SessionContextSnapshot extends ToolContext {
  readonly toolSignature: string
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
}

export interface ToolSession {
  readonly codeModeEnabled: boolean
  readonly mode: string
  readonly contextSnapshot?: SessionContextSnapshot
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!base) base = "tool"
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  if (toolName === "shell") return SHELL_DESCRIPTION
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\nOpenCode agents include "explore" (read-only search/review), "general", "build", and "plan". Optional \`model\` uses "<provider>/<modelID>" (run \`opencode models\` only if you need to look up an exact model ID).`
  }
  if (toolName === "execute") {
    return `${base}\n\nOpenCode Code Mode JavaScript runtime: call \`await tools.<namespace>.<tool>(...)\` or \`await search({ query })\` to inspect hidden MCP and workspace tool namespaces.`
  }
  return base
}

function buildDescriptors(session: ToolSession, input: ToolContext, shell: ShellBridge) {
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []
  if (!session.codeModeEnabled) return { mcpDescriptors, mcpSafeToOriginal }

  const used = new Set<string>()
  const bridgeShell = shell.canAdvertise(session, input.agent)
  for (const [toolName, info] of Object.entries(input.tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (NATIVE_SHADOWED_TOOLS.has(toolName) && !(bridgeShell && toolName === "shell")) continue
    const safeName = sanitizeMcpToolName(toolName, used)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(toolName, info.description || ""),
      inputSchema: info.input,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

export function snapshotFor(session: ToolSession, input: ToolContext, shell: ShellBridge): SessionContextSnapshot {
  // A change in the description or schema must invalidate the cached catalog too.
  const toolSignature = Object.entries(input.tools)
    .map(([name, info]) => {
      let schema: string
      try {
        const stringified = JSON.stringify(info.input ?? null)
        schema = typeof stringified === "string" ? stringified : String(typeof info.input)
      } catch {
        schema = String(typeof info.input)
      }
      return `${name}\0${info.description ?? ""}\0${schema}`
    })
    .sort()
    .join("\0")
  const prev = session.contextSnapshot
  if (prev && prev.systemText === input.systemText && prev.agent === input.agent && prev.toolSignature === toolSignature) {
    return prev
  }
  return { ...input, toolSignature, ...buildDescriptors(session, input, shell) }
}

/** Rebuild the advertised tools after a mode change without rehashing the input schemas. */
export function refreshDescriptors(session: ToolSession, shell: ShellBridge): SessionContextSnapshot | undefined {
  const snapshot = session.contextSnapshot
  if (snapshot) return { ...snapshot, ...buildDescriptors(session, snapshot, shell) }
}

/** agy caches tools/list per ACP session. Plan can hide shell even with identical input schemas. */
export function acpToolsSignatureFor(session: ToolSession): string {
  if (!session.codeModeEnabled) return "pure"
  const snap = session.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.mcpSafeToOriginal.has("shell")}:${snap.toolSignature}`
}
