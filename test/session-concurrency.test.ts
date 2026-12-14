import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  resolveIdleTimeoutMs,
  type AcpProcess,
  type AcpProcessOptions,
} from "../src/acp-client.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function createFakePluginCtx(options?: Record<string, unknown>) {
  const store = new Map<string, string>()
  return {
    store,
    ctx: {
      options,
      storage: {
        get: (key: string) => Effect.sync(() => store.get(key) ?? null),
        set: (key: string, value: string) =>
          Effect.sync(() => {
            store.set(key, value)
          }),
        remove: (key: string) =>
          Effect.sync(() => {
            store.delete(key)
          }),
      },
      session: {
        get: () => Effect.succeed(undefined),
        update: () => Effect.void,
      },
      permission: {
        ask: () => Effect.void,
      },
    } as any,
  }
}

async function drainStream(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

function createFakeProc(opts?: {
  onPrompt?: (
    sessionId: string,
    prompt: any,
    emit: (u: any) => void,
  ) => Promise<{ stopReason: string }>
  onSetMode?: (sessionId: string, modeId: string) => Promise<void>
  sessionId?: string
  hasPendingServerRequests?: () => boolean
}) {
  let closed = false
  let updateCb: ((sid: string, u: any) => void) | undefined
  const calls = {
    newSession: 0,
    resumeSession: 0,
    closeSession: 0,
    dispose: 0,
    cancel: 0,
    prompt: 0,
  }
  const proc = {
    get isClosed() {
      return closed
    },
    get hasPendingServerRequests() {
      return opts?.hasPendingServerRequests?.() ?? false
    },
    attachCallbacks(cb: AcpProcessOptions) {
      updateCb = cb.onUpdate
    },
    async initialize() {
      return { protocolVersion: 1 }
    },
    async authenticate() {
      return {}
    },
    async newSession() {
      calls.newSession++
      return { sessionId: opts?.sessionId ?? "acp-sess-1" }
    },
    async resumeSession(p: { sessionId: string }) {
      calls.resumeSession++
      return { sessionId: p.sessionId }
    },
    async setModel() {
      return {}
    },
    async setMode(sid: string, modeId: string) {
      if (opts?.onSetMode) await opts.onSetMode(sid, modeId)
      return {}
    },
    async setConfigOption() {
      return {}
    },
    async prompt(sid: string, prompt: any) {
      calls.prompt++
      const emit = (u: any) => updateCb?.(sid, u)
      if (opts?.onPrompt) return opts.onPrompt(sid, prompt, emit)
      emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
      return { stopReason: "end_turn" }
    },
    notifyCancel() {
      calls.cancel++
    },
    async cancel() {
      calls.cancel++
      return true
    },
    async closeSession() {
      calls.closeSession++
      return {}
    },
    killImmediate() {
      closed = true
    },
    async dispose() {
      calls.dispose++
      closed = true
    },
  }
  return { proc: proc as unknown as AcpProcess, calls }
}

describe("resolveIdleTimeoutMs", () => {
  test("uses 30m default, honors option and AGY_IDLE_TIMEOUT_MS, rejects invalid values", () => {
    expect(resolveIdleTimeoutMs(undefined, {})).toBe(DEFAULT_IDLE_TIMEOUT_MS)
    expect(resolveIdleTimeoutMs(5_000.8, {})).toBe(5_000)
    expect(resolveIdleTimeoutMs(undefined, { AGY_IDLE_TIMEOUT_MS: "120000" })).toBe(120_000)
    expect(resolveIdleTimeoutMs(250, { AGY_IDLE_TIMEOUT_MS: "120000" })).toBe(250)
    expect(resolveIdleTimeoutMs(0, { AGY_IDLE_TIMEOUT_MS: "0" })).toBe(DEFAULT_IDLE_TIMEOUT_MS)
    expect(resolveIdleTimeoutMs(-1, { AGY_IDLE_TIMEOUT_MS: "nope" })).toBe(DEFAULT_IDLE_TIMEOUT_MS)
    expect(resolveIdleTimeoutMs(9_999_999_999, {})).toBe(2_147_483_647)
  })
})

describe("Idle child reaper", () => {
  test("reaps idle child without closing or deleting stored session, so next turn resumes", async () => {
    const spawned: ReturnType<typeof createFakeProc>[] = []
    const { ctx, store } = createFakePluginCtx({ idleTimeoutMs: 60 })
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      createProc: (opts) => {
        const fake = createFakeProc({ sessionId: "acp-idle-1" })
        fake.proc && (fake.proc as any).attachCallbacks(opts)
        spawned.push(fake)
        return fake.proc
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const headers = { "x-opencode-session-id": "sess-idle" }

      const turn1 = await drainStream(
        (await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers,
        } as any)).stream,
      )
      expect(turn1.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")
      expect(spawned.length).toBe(1)
      expect(store.get("antigravity-acp:session:sess-idle")).toBe("acp-idle-1")

      // Wait for idle reaper to dispose child #1.
      await Bun.sleep(150)
      expect(spawned[0]!.calls.dispose).toBe(1)
      expect(spawned[0]!.calls.closeSession).toBe(0)
      expect(store.get("antigravity-acp:session:sess-idle")).toBe("acp-idle-1")

      // Next turn must spawn child #2 and resume acp-idle-1 rather than calling newSession.
      const turn2 = await drainStream(
        (await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "hello" }] },
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: "ok",
                  providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "again" }] },
          ],
          headers,
        } as any)).stream,
      )
      expect(turn2.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")
      expect(spawned.length).toBe(2)
      expect(spawned[1]!.calls.resumeSession).toBe(1)
      expect(spawned[1]!.calls.newSession).toBe(0)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("defers reaping while setMode or ACP server requests are in flight", async () => {
    let serverReqPending = true
    let releaseMode!: () => void
    const modeGate = new Promise<void>((r) => {
      releaseMode = r
    })
    const fake = createFakeProc({
      sessionId: "acp-busy",
      hasPendingServerRequests: () => serverReqPending,
      onSetMode: async (_sid, modeId) => {
        if (modeId === "plan") await modeGate
      },
    })
    const { ctx } = createFakePluginCtx({ idleTimeoutMs: 50 })
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      createProc: (opts) => {
        ;(fake.proc as any).attachCallbacks(opts)
        return fake.proc
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const headers = { "x-opencode-session-id": "sess-defer" }

      await drainStream(
        (await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          headers,
        } as any)).stream,
      )

      // While hasPendingServerRequests is true, reaper must reschedule rather than dispose.
      await Bun.sleep(130)
      expect(fake.calls.dispose).toBe(0)

      // Release server request, immediately enter setMode("plan") so modeSetPending holds off reaping.
      const modePromise = bridge.setMode("sess-defer", "plan")
      serverReqPending = false
      await Bun.sleep(130)
      expect(fake.calls.dispose).toBe(0)

      // Once setMode finishes, reaper disposes the now-idle child.
      releaseMode()
      await modePromise
      await Bun.sleep(130)
      expect(fake.calls.dispose).toBe(1)
    } finally {
      releaseMode?.()
      await bridge.disposeAll()
    }
  })
})

describe("Auxiliary request isolation", () => {
  test("fails non-primary requests fast without interrupting an active primary turn", async () => {
    let resolvePrompt!: (r: { stopReason: string }) => void
    const fake = createFakeProc({
      sessionId: "acp-aux",
      onPrompt: (_sid, _prompt, emit) =>
        new Promise((resolve) => {
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "primary-ok" } })
          resolvePrompt = resolve
        }),
    })
    const { ctx } = createFakePluginCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      createProc: (opts) => {
        ;(fake.proc as any).attachCallbacks(opts)
        return fake.proc
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const primaryRes = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "main work" }] }],
        headers: { "x-opencode-session-id": "sess-aux" },
      } as any)
      const primaryDrain = drainStream(primaryRes.stream)

      for (const kind of ["compaction", "generate", "title"]) {
        await expect(
          lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "aux" }] }],
            headers: {
              "x-opencode-session-id": "sess-aux",
              "x-opencode-request-kind": kind,
            },
          } as any),
        ).rejects.toThrow(`Cannot run Antigravity ACP "${kind}" request while an active turn is in progress`)
      }

      // Primary turn was never cancelled and still completes normally.
      expect(fake.calls.cancel).toBe(0)
      resolvePrompt({ stopReason: "end_turn" })
      const parts = await primaryDrain
      expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("primary-ok")
      expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")
    } finally {
      resolvePrompt?.({ stopReason: "end_turn" })
      await bridge.disposeAll()
    }
  })

  test("rejects auxiliary request if a primary request arrives during an async setup await", async () => {
    let releaseCooldown!: () => void
    const cooldownGate = new Promise<void>((r) => {
      releaseCooldown = r
    })
    const fake = createFakeProc({ sessionId: "acp-race" })
    const { ctx } = createFakePluginCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      createProc: (opts) => {
        ;(fake.proc as any).attachCallbacks(opts)
        return fake.proc
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const origLoad = (bridge as any).loadPersistedCooldown.bind(bridge)
      let firstCall = true
      ;(bridge as any).loadPersistedCooldown = async () => {
        if (firstCall) {
          firstCall = false
          await cooldownGate
        }
        return origLoad()
      }

      // Start an auxiliary request while idle; it pauses at loadPersistedCooldown.
      const auxPromise = lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "title" }] }],
        headers: {
          "x-opencode-session-id": "sess-race",
          "x-opencode-request-kind": "title",
        },
      } as any)

      // Before cooldownGate resolves, a primary request enters and reserves primaryPending.
      const s = (bridge as any).getOrCreateSession("sess-race")
      s.primaryPending = 1
      releaseCooldown()

      await expect(auxPromise).rejects.toThrow(
        'Cannot run Antigravity ACP "title" request while an active turn is in progress',
      )
      s.primaryPending = 0
      expect(fake.calls.prompt).toBe(0)
    } finally {
      releaseCooldown?.()
      await bridge.disposeAll()
    }
  })
})

describe("Dead-turn replay guard", () => {
  test("stops late tool-result continuation cleanly without prompting agy, then allows fresh user input", async () => {
    const fake = createFakeProc({ sessionId: "acp-dead" })
    const { ctx } = createFakePluginCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      createProc: (opts) => {
        ;(fake.proc as any).attachCallbacks(opts)
        return fake.proc
      },
    })

    try {
      const s = (bridge as any).getOrCreateSession("sess-dead")
      // Simulate an active turn with a dispatched relayed tool call that gets interrupted.
      s.activeTurn = {
        bufferedParts: [],
        partSeq: 1,
        activeNativeTools: new Map(),
        relayedUpdateIds: new Set(),
        pendingMcpCalls: new Map(),
        dispatchedCallIds: new Set(["call-abandoned-1"]),
        promptSettled: false,
      }
      await bridge.handleInterrupt("sess-dead", "Interrupted by user")

      const lm = bridge.createLanguageModel("gemini-3-flash")
      const headers = { "x-opencode-session-id": "sess-dead" }

      // Late continuation carrying only the abandoned call's tool-result must stop cleanly without prompting agy.
      const lateParts = await drainStream(
        (await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "old prompt" }] },
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: "call-abandoned-1", toolName: "execute", input: {} }],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "call-abandoned-1",
                  toolName: "execute",
                  output: { type: "text", value: "late output" },
                },
              ],
            },
          ],
          headers,
        } as any)).stream,
      )
      const lateFinish = lateParts.find((p) => p.type === "finish")
      expect(lateFinish?.finishReason?.raw).toBe("dead_turn_continuation")
      expect(lateFinish?.providerMetadata?.[ACP_PROVIDER_ID]?.localStatus).toBe(true)
      expect(fake.calls.prompt).toBe(0)

      // A fresh user message after the abandoned tool-result clears the guard and runs normally.
      const freshParts = await drainStream(
        (await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "old prompt" }] },
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: "call-abandoned-1", toolName: "execute", input: {} }],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "call-abandoned-1",
                  toolName: "execute",
                  output: { type: "text", value: "late output" },
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "new request" }] },
          ],
          headers,
        } as any)).stream,
      )
      expect(freshParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")
      expect(fake.calls.prompt).toBe(1)
    } finally {
      await bridge.disposeAll()
    }
  })
})
