import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { AcpPermissionOption, AcpPermissionOutcome, AcpPermissionRequestParams } from "./acp-client.js"
import { isShellRelay, type ShellBridge } from "./shell-bridge.js"
import type { ToolSession } from "./tool-catalog.js"

type Permission = Pick<Plugin.Context["permission"], "assert">
type PermissionInput = Parameters<Permission["assert"]>[0]

function defaultOptions(options: readonly AcpPermissionOption[]) {
  return {
    allowOpt: options.find(
      (o) => o.kind === "allow_once" || o.kind === "allow_always" || o.optionId.includes("allow"),
    ) ?? options[0],
    denyOpt: options.find(
      (o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId.includes("deny"),
    ),
  }
}

function select(option: AcpPermissionOption | undefined): AcpPermissionOutcome {
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }
}

export async function handlePermissionRequest(
  permission: Permission,
  shell: ShellBridge,
  session: ToolSession & { readonly sessionID: string },
  params: AcpPermissionRequestParams,
): Promise<AcpPermissionOutcome> {
  const options = params.options ?? []
  const call = params.toolCall
  const name = String(call?.name ?? call?.kind ?? "unknown")
  const shellRequest = isShellRelay(name, call?.rawInput)
  const choices = shellRequest ? shell.permissionOptions(session, options) : defaultOptions(options)
  if (!choices) return { outcome: "cancelled" }

  // Other internal MCP calls defer to OpenCode. Shell also honors the ACP approval mode.
  if (session.mode === "auto" || (!shellRequest && name.startsWith("mcp_oc_"))) {
    return select(choices.allowOpt)
  }

  const title = String(call?.title ?? name)
  const resources: string[] = []
  if (Array.isArray(call?.locations)) {
    for (const loc of call.locations) {
      if (loc?.path) resources.push(loc.path)
    }
  }
  if (resources.length === 0) resources.push(title)

  try {
    await Effect.runPromise(permission.assert({
      sessionID: session.sessionID as PermissionInput["sessionID"],
      agent: (session.contextSnapshot?.agent ?? "build") as PermissionInput["agent"],
      action: `antigravity.${call?.kind ?? name}`,
      resources,
      metadata: { tool: name, title, rawInput: call?.rawInput },
    }))
    return select(choices.allowOpt)
  } catch {
    return select(choices.denyOpt)
  }
}
