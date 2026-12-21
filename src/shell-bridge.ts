import type { AcpPermissionOption } from "./acp-client.js"

export const SHELL_DESCRIPTION =
  "Run a command in OpenCode. Use for commands the user wants to monitor in the Shell tab or move to the background with Ctrl+B."

const SHELL_PREAMBLE =
  "Use the oc/shell MCP tool for terminal commands instead of run_command so the user can monitor them in OpenCode and press Ctrl+B. " +
  "Run in the foreground unless the user requests background execution. If denied or unavailable, stop and report it without retrying through another tool."

interface ShellSession {
  readonly codeModeEnabled: boolean
  readonly mode: string
  readonly contextSnapshot?: {
    readonly agent: string
    readonly mcpSafeToOriginal: ReadonlyMap<string, string>
  }
}

// agy can report a lazy MCP call before the HTTP request reaches the relay.
// Registering it as a native tool would block the very call it is waiting for.
export function isShellRelay(name: string, input: unknown): boolean {
  if (name === "mcp_oc_shell") return true
  if (name !== "call_mcp_tool" || !input || typeof input !== "object") return false
  return "ServerName" in input && input.ServerName === "oc" && "ToolName" in input && input.ToolName === "shell"
}

export class ShellBridge {
  readonly enabled: boolean

  constructor(bridgeNativeTools: unknown = ["shell"]) {
    this.enabled = Array.isArray(bridgeNativeTools) && bridgeNativeTools.includes("shell")
  }

  canAdvertise(session: ShellSession, agent: string): boolean {
    return this.enabled && session.codeModeEnabled && session.mode !== "plan" && agent !== "plan"
  }

  // tools/list is advisory. Recheck the live catalog at approval and dispatch.
  canRelay(session: ShellSession): boolean {
    const snapshot = session.contextSnapshot
    return snapshot?.mcpSafeToOriginal.get("shell") === "shell" && this.canAdvertise(session, snapshot.agent)
  }

  permissionOptions(session: ShellSession, options: readonly AcpPermissionOption[]) {
    if (!this.canRelay(session)) return
    const allowOpt = options.find((o) => o.kind === "allow_once")
    if (!allowOpt) return
    return { allowOpt, denyOpt: options.find((o) => o.kind === "reject_once") }
  }

  preamble(session: ShellSession): string | undefined {
    if (this.canRelay(session) && process.env.ANTIGRAVITY_ACP_PREAMBLE !== "off") return SHELL_PREAMBLE
  }
}
