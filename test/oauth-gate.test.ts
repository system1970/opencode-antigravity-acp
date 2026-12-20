import { afterEach, expect, test } from "bun:test"
import { AcpProcess, resetPersonalOAuthForTests } from "../src/acp-client.js"

// Exercise the real authenticate method without starting agy or a browser.
function worker(request: (method: string, payload: any) => Promise<unknown>): AcpProcess {
  return Object.assign(Object.create(AcpProcess.prototype), { request })
}

const oauth = { methodId: "oauth-personal" }
const apiKey = { methodId: "gemini-api-key", apiKey: "test-key" }

afterEach(resetPersonalOAuthForTests)

test("only one worker sends interactive authenticate; success releases the gate", async () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const calls: string[] = []
  const first = worker(async () => {
    calls.push("first")
    await pending
  })
  const other = worker(async () => { calls.push("other") })
  const attempt = first.authenticate(oauth)
  try {
    await expect(other.authenticate(oauth)).rejects.toThrow(/in progress.*retry/)
    await expect(other.authenticate(oauth)).rejects.toThrow(/in progress.*retry/)
    expect(calls).toEqual(["first"])
  } finally {
    finish()
    await attempt
  }
  await other.authenticate(oauth)
  expect(calls).toEqual(["first", "other"])
})

for (const reason of ["EOF", "sign-in cancelled", "authentication failed"]) {
  test(`${reason} starts a bounded OAuth cooldown across workers`, async () => {
    const failed = worker(async () => { throw new Error(reason) })
    let calls = 0
    const next = worker(async () => { calls++ })
    const now = Date.now
    let time = now()
    Date.now = () => time
    try {
      await expect(failed.authenticate(oauth)).rejects.toThrow(reason)
      await expect(next.authenticate(oauth)).rejects.toThrow(/retry in 15s/)
      time += 14_999
      await expect(next.authenticate(oauth)).rejects.toThrow(/retry in 1s/)
      expect(calls).toBe(0)
      time++
      await next.authenticate(oauth)
      await next.authenticate(oauth)
      expect(calls).toBe(2)
    } finally {
      Date.now = now
    }
  })
}

test("API key and platform auth bypass both OAuth states without releasing the gate", async () => {
  let cancel!: () => void
  const pending = new Promise<void>((_, reject) => { cancel = () => reject(new Error("EOF")) })
  const attempt = worker(() => pending).authenticate(oauth)
  const other = worker(async (method, payload) => {
    expect(method).toBe("authenticate")
    return payload
  })
  try {
    expect(await other.authenticate(apiKey)).toEqual({ methodId: apiKey.methodId, _meta: { apiKey: apiKey.apiKey } })
    await expect(other.authenticate(oauth)).rejects.toThrow(/in progress/)
  } finally {
    cancel()
    await expect(attempt).rejects.toThrow("EOF")
  }
  await other.authenticate(apiKey)
  await other.authenticate({ methodId: "agent-platform" })
  await expect(other.authenticate(oauth)).rejects.toThrow(/retry in/)
})

test("benign responses do not start a cooldown", async () => {
  for (const reason of ["already authenticated", "Method not found"]) {
    const proc = worker(async () => { throw new Error(reason) })
    expect(await proc.authenticate(oauth)).toBeUndefined()
  }
  await worker(async () => ({})).authenticate(oauth)
})
