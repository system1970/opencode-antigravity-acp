import { describe, expect, test } from "bun:test"
import { Effect, Logger, Stream } from "effect"
import plugin from "../src/index.js"

async function waitFor(cond: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (cond()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting after ${ms}ms`)
}

describe("event subscription fault isolation and cold session.deleted cleanup", () => {
  test("logs rejected and defective event handlers with cause and keeps processing subsequent events", async () => {
    const store = new Map<string, unknown>([
      ["antigravity-acp:session:cold-1", "acp-cold-1"],
      ["antigravity-acp:preamble:cold-1", "acp-cold-1"],
      ["antigravity-acp:session:cold-2", "acp-cold-2"],
      ["antigravity-acp:preamble:cold-2", "acp-cold-2"],
      ["antigravity-acp:model-catalog:v1", { updatedAt: Date.now(), models: [] }],
    ])
    const removedKeys: string[] = []
    const warnings: Array<{ message: string; payload: unknown }> = []

    const captureLogger = Logger.make((opts) => {
      if (String(opts.logLevel).toLowerCase() === "warn" || String(opts.logLevel).toLowerCase() === "warning") {
        const msg = Array.isArray(opts.message) ? opts.message : [opts.message]
        warnings.push({
          message: String(msg[0] ?? ""),
          payload: msg[1],
        })
      }
    })

    const defectiveEvent = {
      type: "session.deleted",
      get data() {
        throw new Error("simulated sync event defect")
      },
    }

    const events = [
      // 1) Non-ACP cold session: must not touch storage.remove.
      { type: "session.deleted", data: { sessionID: "non-acp-session" } },
      // 2) Cold session whose storage.remove fails -> exercises deleteSession propagation + Effect.catch.
      { type: "session.deleted", data: { sessionID: "cold-1" } },
      // 3) Defective event -> exercises Effect.catchDefect.
      defectiveEvent,
      // 4) Subsequent cold session -> must still be cleaned up (session + preamble marker).
      { type: "session.deleted", data: { sessionID: "cold-2" } },
    ]

    const mockCtx: any = {
      location: { directory: "/tmp/acp-event-test" },
      options: {},
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) =>
          Effect.sync(() => {
            removedKeys.push(k)
            if (k === "antigravity-acp:session:cold-1") {
              throw new Error("simulated storage remove failure on cold-1")
            }
            store.delete(k)
          }),
      },
      provider: {
        transform: () => Effect.void,
        reload: () => Effect.void,
      },
      aisdk: { hook: () => Effect.void },
      session: {
        hook: () => Effect.void,
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-event-test" } }),
        update: () => Effect.void,
      },
      rpc: { register: () => Effect.void },
      permission: { assert: () => Effect.void },
      event: {
        subscribe: () => Stream.fromIterable(events),
      },
    }

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(mockCtx)
          yield* Effect.promise(() =>
            waitFor(() => !store.has("antigravity-acp:session:cold-2") && !store.has("antigravity-acp:preamble:cold-2"), 2_000),
          )
        }),
      ).pipe(Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false }))),
    )

    // Non-ACP session triggered zero removals.
    expect(removedKeys).not.toContain("antigravity-acp:session:non-acp-session")

    // Both the storage-remove error and the sync event defect reached the warning handler with their causes.
    const handlerWarnings = warnings.filter((w) => w.message === "Antigravity ACP event handler failed")
    expect(handlerWarnings.length).toBe(2)
    expect(handlerWarnings[0]!.payload).toEqual({
      eventType: "session.deleted",
      error: "simulated storage remove failure on cold-1",
    })
    expect(handlerWarnings[1]!.payload).toEqual({
      eventType: "session.deleted",
      error: "simulated sync event defect",
    })

    // Cold session #1 still had its preamble cleanup attempted even though the session key removal failed.
    expect(removedKeys).toContain("antigravity-acp:preamble:cold-1")
    expect(store.has("antigravity-acp:preamble:cold-1")).toBe(false)

    // Subsequent event cold-2 succeeded despite both earlier faults.
    expect(store.has("antigravity-acp:session:cold-2")).toBe(false)
    expect(store.has("antigravity-acp:preamble:cold-2")).toBe(false)
  })
})
