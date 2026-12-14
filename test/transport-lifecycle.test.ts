import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import {
  AcpProcess,
  AcpTimeoutError,
  DEFAULT_PROMPT_TIMEOUT_MS,
  resolvePromptTimeoutMs,
} from "../src/acp-client.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

const tempDirs: string[] = []

function makeFakeAgy(scriptBody: string): { dir: string; bin: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agy-transport-test-"))
  tempDirs.push(dir)
  const scriptPath = path.join(dir, "fake-agy.mjs")
  const binPath = path.join(dir, "fake-agy.sh")
  writeFileSync(scriptPath, scriptBody, "utf8")
  writeFileSync(
    binPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    "utf8",
  )
  chmodSync(binPath, 0o755)
  return { dir, bin: binPath }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    if (err?.code === "ESRCH") return false
    return true
  }
}

async function waitForPidDead(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await Bun.sleep(20)
  }
  return !isPidAlive(pid)
}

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("resolvePromptTimeoutMs", () => {
  test("uses 90m default, honors option and AGY_PROMPT_TIMEOUT_MS, rejects invalid values", () => {
    expect(resolvePromptTimeoutMs(undefined, {})).toBe(DEFAULT_PROMPT_TIMEOUT_MS)
    expect(resolvePromptTimeoutMs(12_345.9, {})).toBe(12_345)
    expect(resolvePromptTimeoutMs(undefined, { AGY_PROMPT_TIMEOUT_MS: "60000" })).toBe(60_000)
    expect(resolvePromptTimeoutMs(500, { AGY_PROMPT_TIMEOUT_MS: "60000" })).toBe(500)
    expect(resolvePromptTimeoutMs(0, { AGY_PROMPT_TIMEOUT_MS: "0" })).toBe(
      DEFAULT_PROMPT_TIMEOUT_MS,
    )
    expect(resolvePromptTimeoutMs(-5, { AGY_PROMPT_TIMEOUT_MS: "abc" })).toBe(
      DEFAULT_PROMPT_TIMEOUT_MS,
    )
    expect(resolvePromptTimeoutMs(9_999_999_999, {})).toBe(2_147_483_647)
  })
})

describe("AcpProcess inactivity timeout and pause semantics", () => {
  test("times out silent prompts with AcpTimeoutError and resets on child updates", async () => {
    const { dir, bin } = makeFakeAgy(`
      import readline from "node:readline"
      const rl = readline.createInterface({ input: process.stdin })
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
      rl.on("line", (line) => {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
        if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1" } })
        if (msg.method === "session/prompt") {
          const text = msg.params?.prompt?.[0]?.text ?? ""
          if (text === "active") {
            let i = 0
            const iv = setInterval(() => {
              i++
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } },
              })
              if (i >= 5) {
                clearInterval(iv)
                send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
              }
            }, 45)
          }
          // "silent" intentionally never responds
        }
      })
    `)

    const proc = new AcpProcess({ cwd: dir, binaryPath: bin, promptTimeoutMs: 120 })
    try {
      await proc.initialize()
      await proc.newSession({ cwd: dir })

      // 5 chunks * 45ms = 225ms > 120ms timeout, must still succeed because each update resets the timer.
      const activeRes = await proc.prompt("acp-1", [{ type: "text", text: "active" }])
      expect(activeRes.stopReason).toBe("end_turn")

      // Silent prompt must reject with AcpTimeoutError.
      await expect(
        proc.prompt("acp-1", [{ type: "text", text: "silent" }]),
      ).rejects.toBeInstanceOf(AcpTimeoutError)
    } finally {
      await proc.dispose()
    }
  })

  test("pauses inactivity timer during long permission and elicitation waits, then re-arms after reply", async () => {
    const { dir, bin } = makeFakeAgy(`
      import readline from "node:readline"
      const rl = readline.createInterface({ input: process.stdin })
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
      let promptId = null
      let mode = ""
      rl.on("line", (line) => {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
        if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-wait" } })
        if (msg.method === "session/prompt") {
          promptId = msg.id
          mode = msg.params?.prompt?.[0]?.text ?? ""
          if (mode === "perm" || mode === "perm-then-stall") {
            send({
              jsonrpc: "2.0",
              id: 500,
              method: "session/request_permission",
              params: { sessionId: "acp-wait", options: [{ optionId: "allow", kind: "allow_once" }] },
            })
          } else if (mode === "elicit") {
            send({
              jsonrpc: "2.0",
              id: 501,
              method: "elicitation/create",
              params: { message: "Pick one", requestedSchema: { type: "object", properties: {} } },
            })
          }
          return
        }
        if (msg.id === 500 && promptId !== null) {
          if (mode === "perm") {
            const id = promptId
            promptId = null
            send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
          }
          // perm-then-stall intentionally goes silent after receiving permission reply
        }
        if (msg.id === 501 && promptId !== null) {
          const id = promptId
          promptId = null
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
        }
      })
    `)

    const proc = new AcpProcess({
      cwd: dir,
      binaryPath: bin,
      promptTimeoutMs: 100,
      onPermissionRequest: async () => {
        await Bun.sleep(280)
        return { outcome: "selected", optionId: "allow" }
      },
      onElicitation: async () => {
        await Bun.sleep(280)
        return { action: "accept", content: {} }
      },
    })
    try {
      await proc.initialize()
      await proc.newSession({ cwd: dir })

      // Both user waits exceed 2.5x promptTimeoutMs (280ms > 100ms) and must succeed.
      const permRes = await proc.prompt("acp-wait", [{ type: "text", text: "perm" }])
      expect(permRes.stopReason).toBe("end_turn")

      const elicitRes = await proc.prompt("acp-wait", [{ type: "text", text: "elicit" }])
      expect(elicitRes.stopReason).toBe("end_turn")

      // After the user answers, the timer must re-arm so a subsequent child stall still times out.
      await expect(
        proc.prompt("acp-wait", [{ type: "text", text: "perm-then-stall" }]),
      ).rejects.toBeInstanceOf(AcpTimeoutError)
    } finally {
      await proc.dispose()
    }
  })
})

describe("AcpProcess stdin failure and OS child termination", () => {
  test("stdin close fails pending RPCs and dispose() still terminates the live OS child", async () => {
    const { dir, bin } = makeFakeAgy(`
      import readline from "node:readline"
      const rl = readline.createInterface({ input: process.stdin })
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
      // Stay alive even if stdin closes so dispose() must explicitly signal the process.
      const keepAlive = setInterval(() => {}, 1000)
      process.on("SIGTERM", () => {
        clearInterval(keepAlive)
        process.exit(0)
      })
      rl.on("line", (line) => {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
      })
    `)

    const proc = new AcpProcess({ cwd: dir, binaryPath: bin })
    const pid = (proc as any).proc.pid as number
    expect(typeof pid).toBe("number")
    expect(isPidAlive(pid)).toBe(true)

    try {
      await proc.initialize()
      const pending = proc.request("session/new", { cwd: dir, mcpServers: [] }, 5_000)

      // Simulate broken stdin while child OS process stays alive.
      ;(proc as any).proc.stdin.destroy(new Error("broken pipe"))

      await expect(pending).rejects.toThrow(/broken pipe|stdin closed/)
      expect(proc.isClosed).toBe(true)
      expect(isPidAlive(pid)).toBe(true)

      await proc.dispose()
      expect(await waitForPidDead(pid)).toBe(true)
    } finally {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      }
    }
  })

  test("killImmediate() after stdin close still terminates the live OS child", async () => {
    const { dir, bin } = makeFakeAgy(`
      const keepAlive = setInterval(() => {}, 1000)
      process.on("SIGTERM", () => {
        clearInterval(keepAlive)
        process.exit(0)
      })
    `)

    const proc = new AcpProcess({ cwd: dir, binaryPath: bin })
    const pid = (proc as any).proc.pid as number
    expect(isPidAlive(pid)).toBe(true)

    try {
      ;(proc as any).proc.stdin.destroy(new Error("EPIPE"))
      await Bun.sleep(30)
      expect(proc.isClosed).toBe(true)
      expect(isPidAlive(pid)).toBe(true)

      proc.killImmediate()
      expect(await waitForPidDead(pid)).toBe(true)
    } finally {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      }
    }
  })
})

describe("SessionBridgeManager relayed-tool pause and prompt timeout handling", () => {
  test("pauses prompt inactivity timer during a long relayed OpenCode tool and re-arms after result", async () => {
    const { dir, bin } = makeFakeAgy(`
      import readline from "node:readline"
      const rl = readline.createInterface({ input: process.stdin })
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
      let mcpServer = null
      rl.on("line", async (line) => {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
        if (msg.method === "authenticate") return send({ jsonrpc: "2.0", id: msg.id, result: {} })
        if (msg.method === "session/set_model" || msg.method === "session/set_mode" || msg.method === "session/set_config_option") {
          return send({ jsonrpc: "2.0", id: msg.id, result: {} })
        }
        if (msg.method === "session/new") {
          mcpServer = msg.params?.mcpServers?.[0] ?? null
          return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-relay" } })
        }
        if (msg.method === "session/prompt") {
          const text = msg.params?.prompt?.[0]?.text ?? ""
          const headers = { "content-type": "application/json" }
          for (const h of mcpServer?.headers ?? []) headers[h.name] = h.value
          const res = await fetch(mcpServer.url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "execute", arguments: { code: "return 1" } },
            }),
          })
          const body = await res.json()
          if (text === "relay-then-stall") {
            // Go silent after receiving the tool result to verify the timer re-armed.
            return
          }
          const out = body?.result?.content?.[0]?.text ?? ""
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-relay",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "tool-reply:" + out },
              },
            },
          })
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
        }
      })
    `)

    const { ctx, store } = createFakePluginCtx({ promptTimeoutMs: 120 })
    const bridge = new SessionBridgeManager(ctx, dir, undefined, {
      createProc: (opts) => new AcpProcess({ ...opts, binaryPath: bin }),
    })

    try {
      const s = (bridge as any).getOrCreateSession("sess-relay")
      s.contextSnapshot = {
        mcpDescriptors: [{ name: "execute", description: "run", inputSchema: { type: "object", properties: {} } }],
        mcpSafeToOriginal: new Map([["execute", "execute"]]),
        allowedToolNames: new Set(["execute"]),
      }
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const headers = { "x-opencode-session-id": "sess-relay" }

      // Step 1: start prompt -> child invokes relayed tool -> stream finishes with tool-calls.
      const step1 = await drainStream(
        (await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "run slow tool" }] }],
          headers,
        } as any)).stream,
      )
      const toolCall = step1.find((p) => p.type === "tool-call")
      expect(toolCall).toBeDefined()

      // Simulate a long OpenCode host tool execution (> 2.5x promptTimeoutMs).
      await Bun.sleep(320)

      // Step 2: return tool result -> turn must still be alive and complete with final text.
      const step2 = await drainStream(
        (await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "run slow tool" }] },
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: toolCall.toolCallId, toolName: "execute", input: {} }],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: toolCall.toolCallId,
                  toolName: "execute",
                  output: { type: "text", value: "ok-after-wait" },
                },
              ],
            },
          ],
          headers,
        } as any)).stream,
      )
      const deltas = step2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
      expect(deltas).toBe("tool-reply:ok-after-wait")
      expect(step2.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")

      // Turn 2: slow tool followed by silent child -> re-armed timer must trigger agy_prompt_timeout.
      const step2a = await drainStream(
        (await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "relay-then-stall" }] }],
          headers,
        } as any)).stream,
      )
      const toolCall2 = step2a.find((p) => p.type === "tool-call")
      expect(toolCall2).toBeDefined()
      await Bun.sleep(260)

      const step2b = await drainStream(
        (await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "relay-then-stall" }] },
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: toolCall2.toolCallId, toolName: "execute", input: {} }],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: toolCall2.toolCallId,
                  toolName: "execute",
                  output: { type: "text", value: "done" },
                },
              ],
            },
          ],
          headers,
        } as any)).stream,
      )
      const finish2 = step2b.find((p) => p.type === "finish")
      expect(finish2?.finishReason?.raw).toBe("agy_prompt_timeout")
      expect(finish2?.providerMetadata?.[ACP_PROVIDER_ID]?.localStatus).toBe(true)
      // Stored session ID is preserved so the next turn can resume on a fresh child.
      expect(store.get("antigravity-acp:session:sess-relay")).toBe("acp-relay")
    } finally {
      await bridge.disposeAll()
    }
  })
})
