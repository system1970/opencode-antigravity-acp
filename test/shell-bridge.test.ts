import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { AcpContentBlock, AcpPermissionOption, AcpPermissionRequestParams, AcpProcess, AcpProcessOptions } from "../src/acp-client.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { isShellRelay, ShellBridge } from "../src/shell-bridge.js"

const tool = { description: "local tool", input: { type: "object" } }
const tools = { shell: tool, bash: tool, edit: tool, read: tool, execute: tool }
const rawInput = { ServerName: "oc", ToolName: "shell", Arguments: { command: "pwd" } }
const text = (value: string) => ({ type: "text" as const, text: value })
const hint = expect.objectContaining({ type: "text", text: expect.stringContaining("oc/shell") })

let previousPreamble: string | undefined
beforeEach(() => {
  previousPreamble = process.env.ANTIGRAVITY_ACP_PREAMBLE
  delete process.env.ANTIGRAVITY_ACP_PREAMBLE
})
afterEach(() => {
  if (previousPreamble === undefined) delete process.env.ANTIGRAVITY_ACP_PREAMBLE
  else process.env.ANTIGRAVITY_ACP_PREAMBLE = previousPreamble
})

function setup(option?: unknown, preamble?: string) {
  const prompts: (readonly AcpContentBlock[])[] = []
  const sessions: string[] = []
  let onPermissionRequest: AcpProcessOptions["onPermissionRequest"]
  const ctx = {
    options: option === undefined ? {} : { bridgeNativeTools: option },
    storage: { get: () => Effect.succeed(undefined), set: () => Effect.void, remove: () => Effect.void },
    session: { get: () => Effect.succeed({ location: { directory: "/workspace" } }) },
    permission: { assert: (): Effect.Effect<void, Error> => Effect.void },
  }
  const bridge = new SessionBridgeManager(ctx as never, "/workspace", undefined, {
    readPreamble: () => preamble,
    createProc: (options) => ({
      isClosed: false,
      initialize: async () => { onPermissionRequest = options.onPermissionRequest },
      authenticate: async () => {},
      newSession: async ({ cwd }: { cwd: string }) => {
        expect(cwd).toBe("/workspace")
        const sessionId = `agy-${sessions.length + 1}`
        sessions.push(sessionId)
        return { sessionId }
      },
      setMode: async () => {},
      setModel: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      dispose: async () => {},
      prompt: async (_id: string, blocks: readonly AcpContentBlock[]) => {
        prompts.push(blocks)
        return { stopReason: "end_turn" }
      },
    } as unknown as AcpProcess),
  })
  const snapshot = (agent: string, available: Record<string, typeof tool> = tools) =>
    bridge.updateContextSnapshot("s", { systemText: "", agent, tools: available })
  snapshot("build")
  const session = (bridge as any).sessions.get("s")
  const names = () => [...session.contextSnapshot.mcpSafeToOriginal.keys()]
  const model = bridge.createLanguageModel(bridge.getModels()[0].id)
  const send = (message: string) => model.doGenerate({
    headers: { "x-opencode-session-id": "s" },
    prompt: [{ role: "user", content: [text(message)] }],
  })
  const requestPermission = (params: AcpPermissionRequestParams) => {
    if (!onPermissionRequest) throw new Error("Missing ACP permission handler")
    return onPermissionRequest(params)
  }
  return { bridge, session, names, ctx, snapshot, prompts, sessions, send, requestPermission }
}

describe("OpenCode shell in Code Mode", () => {
  test("empty, invalid and unsupported lists disable shell bridging", async () => {
    for (const option of [[], null, true, false, "shell", ["bash", "edit"]]) {
      const { bridge, names } = setup(option)
      try {
        expect(names()).toEqual(["execute"])
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("only shell is enabled among shadowed tools by default and after a Pure ACP round trip", async () => {
    const { bridge, names } = setup()
    try {
      expect(names()).toEqual(["shell", "execute"])
      await bridge.setCodeMode("s", false)
      expect(names()).toEqual([])
      await bridge.setCodeMode("s", true)
      expect(names()).toEqual(["shell", "execute"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("explicit shell selection still ignores other shadowed tools", async () => {
    const { bridge, names } = setup(["shell", "read"])
    try {
      expect(names()).toEqual(["shell", "execute"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("only the oc shell is recognized for eager and lazy MCP calls", () => {
    expect(isShellRelay("mcp_oc_shell", undefined)).toBe(true)
    expect(isShellRelay("call_mcp_tool", rawInput)).toBe(true)
    expect(isShellRelay("call_mcp_tool", { ...rawInput, ServerName: "other" })).toBe(false)
    expect(isShellRelay("call_mcp_tool", { ...rawInput, ToolName: "execute" })).toBe(false)
    expect(isShellRelay("call_mcp_tool", null)).toBe(false)
    expect(isShellRelay("run_command", rawInput)).toBe(false)
  })

  test("a stale shell mapping cannot bypass Plan, Pure ACP or opt-out", () => {
    const shell = new ShellBridge()
    const contextSnapshot = { agent: "build", mcpSafeToOriginal: new Map([["shell", "shell"]]) }
    const session = { codeModeEnabled: true, mode: "default", contextSnapshot }
    expect(shell.canRelay(session)).toBe(true)
    expect(shell.canRelay({ ...session, mode: "plan" })).toBe(false)
    expect(shell.canRelay({ ...session, contextSnapshot: { ...contextSnapshot, agent: "plan" } })).toBe(false)
    expect(shell.canRelay({ ...session, codeModeEnabled: false })).toBe(false)
    expect(new ShellBridge([]).canRelay(session)).toBe(false)
  })

  test("unavailable shell is absent from the catalog and rejects approval and direct calls", async () => {
    for (const state of ["disabled", "pure", "missing", "plan", "plan-agent"]) {
      const { bridge, session, snapshot, send, requestPermission } = setup(state === "disabled" ? [] : ["shell"])
      if (state === "pure") await bridge.setCodeMode("s", false)
      if (state === "missing") snapshot("build", {})
      if (state === "plan") await bridge.setMode("s", "plan")
      if (state === "plan-agent") snapshot("plan")
      try {
        await send("Start session")
        session.activeTurn = { promptSettled: false }
        expect(session.contextSnapshot.mcpDescriptors.map((t: { name: string }) => t.name)).not.toContain("shell")
        for (const name of ["mcp_oc_shell", "call_mcp_tool"]) {
          expect(await requestPermission({
            toolCall: { name, rawInput },
            options: [{ kind: "allow_once", optionId: "once" }],
          })).toEqual({ outcome: "cancelled" })
        }
        const result = await (bridge as any).handleIncomingMcpCall("s", "shell", rawInput.Arguments, new AbortController().signal)
        expect(result.isError).toBe(true)
      } finally {
        session.activeTurn = undefined
        await bridge.disposeAll()
      }
    }
  })

  test.each(["mcp_oc_shell", "call_mcp_tool"])("%s only selects one-time approvals and refusals", async (name) => {
    const { bridge, session, ctx, send, requestPermission } = setup(["shell"])
    session.mode = "default"
    const request = (options: AcpPermissionOption[]) => requestPermission({
      toolCall: { name, rawInput }, options,
    })
    const always = { kind: "allow_always", optionId: "always" }
    const once = { kind: "allow_once", optionId: "once" }
    try {
      await send("Start session")
      expect(await request([always])).toEqual({ outcome: "cancelled" })
      expect(await request([always, once])).toEqual({ outcome: "selected", optionId: "once" })
      ctx.permission.assert = () => Effect.fail(new Error("denied"))
      const persistent = { kind: "reject_always", optionId: "deny_all" }
      const reject = { kind: "reject_once", optionId: "no" }
      for (const mode of ["default", "accept-edits"]) {
        session.mode = mode
        expect(await request([once])).toEqual({ outcome: "cancelled" })
        expect(await request([once, persistent])).toEqual({ outcome: "cancelled" })
        expect(await request([once, persistent, reject])).toEqual({ outcome: "selected", optionId: "no" })
      }
    } finally {
      await bridge.disposeAll()
    }
  })

  test("lazy oc/shell updates do not block dispatch or hide other MCP servers", async () => {
    const { bridge, session } = setup(["shell"])
    const parts: any[] = []
    const turn = session.activeTurn = {
      activeNativeTools: new Map(), relayedUpdateIds: new Set(), pendingMcpCalls: new Map(),
      dispatchedCallIds: new Set(), partSeq: 0, bufferedParts: [],
      controller: { enqueue: (part: any) => parts.push(part), close: () => {} },
    }
    const update = (server: string) => (bridge as any).handleAcpUpdate(session, {
      sessionUpdate: "tool_call", toolCallId: server, name: "call_mcp_tool",
      rawInput: { ...rawInput, ServerName: server }, kind: "execute", status: "in_progress",
    })
    const abort = new AbortController()
    try {
      update("other")
      expect(turn.activeNativeTools.has("other")).toBe(true)
      ;(bridge as any).handleAcpUpdate(session, { sessionUpdate: "tool_call_update", toolCallId: "other", status: "completed" })
      update("oc")
      expect(turn.activeNativeTools.size).toBe(0)
      const result = (bridge as any).handleIncomingMcpCall("s", "shell", rawInput.Arguments, abort.signal)
      ;(bridge as any).tryFlushToolCalls(session, turn)
      const calls = parts.filter((p) => p.type === "tool-call" && !p.providerExecuted)
      expect(calls).toHaveLength(1)
      expect(calls[0].toolName).toBe("shell")
      expect(JSON.parse(calls[0].input)).toEqual(rawInput.Arguments)
      abort.abort()
      await result
    } finally {
      abort.abort()
      clearTimeout(session.activeTurn?.flushTimer)
      session.activeTurn = undefined
      await bridge.disposeAll()
    }
  })

  test("Code Mode adds one shell hint by default before the owner's optional preamble", async () => {
    const { bridge, prompts, send } = setup(undefined, "Owner instructions")
    try {
      await send("Run sleep 30")
      await send("Check git version")
      expect(prompts[0]).toEqual([hint, text("Owner instructions"), text("Run sleep 30")])
      expect(prompts[1]).toEqual([text("Check git version")])
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each(["agent", "mode"])("Plan via %s refreshes the shell catalog and hint on returning to Build", async (via) => {
    const { bridge, prompts, send, sessions, snapshot } = setup()
    const select = async (plan: boolean) => {
      if (via === "mode") await bridge.setMode("s", plan ? "plan" : "default")
      snapshot(via === "agent" && plan ? "plan" : "build")
      expect(bridge.getState("s").relayedToolCount).toBe(plan ? 1 : 2)
    }
    try {
      await select(true)
      await send("plan")
      await select(false)
      await send("build")
      await send("follow-up")
      await select(true)
      await send("plan again")
      expect(sessions).toEqual(["agy-1", "agy-2", "agy-3"])
      expect(prompts[0]).toEqual([text("plan")])
      expect(prompts[1]).toEqual([hint, text("build")])
      expect(prompts[2]).toEqual([text("follow-up")])
      expect(prompts[3]).toEqual([text("plan again")])
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each(["disabled", "pure", "off", "missing", "plan"])("no shell hint: %s", async (state) => {
    if (state === "off") process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
    const { bridge, prompts, send, snapshot } = setup(state === "disabled" ? [] : undefined)
    try {
      if (state === "pure") await bridge.setCodeMode("s", false)
      if (state === "missing") snapshot("build", {})
      if (state === "plan") snapshot("plan")
      await send("Check git version")
      expect(prompts[0]).toEqual([text("Check git version")])
    } finally {
      await bridge.disposeAll()
    }
  })
})
