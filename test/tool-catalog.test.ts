import { expect, test } from "bun:test"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { ShellBridge } from "../src/shell-bridge.js"
import { acpToolsSignatureFor, refreshDescriptors, snapshotFor } from "../src/tool-catalog.js"

const shell = new ShellBridge()
const tool = { description: "local tool", input: { type: "object" } }
const session = { codeModeEnabled: true, mode: "default" }

test("MCP names stay reversible after sanitization and exclude native duplicates", () => {
  const tools = { "a.b": tool, a_b: tool, question: tool, [ACP_PROVIDER_ID]: tool, read: tool }
  const snapshot = snapshotFor(session, { agent: "build", systemText: "", tools }, shell)
  expect(snapshot.mcpDescriptors.map((t) => t.name)).toEqual(["a_b", "a_b_2"])
  expect([...snapshot.mcpSafeToOriginal]).toEqual([["a_b", "a.b"], ["a_b_2", "a_b"]])
})

test("mode changes invalidate the ACP catalog only when the exposed tools change", () => {
  const input = { agent: "build", systemText: "", tools: { shell: tool, execute: tool } }
  const contextSnapshot = snapshotFor(session, input, shell)
  const build = { ...session, contextSnapshot }
  expect(snapshotFor(build, input, shell)).toBe(contextSnapshot)
  const plan = { ...build, mode: "plan" }
  plan.contextSnapshot = refreshDescriptors(plan, shell)!
  expect(plan.contextSnapshot.mcpDescriptors.map((t) => t.name)).toEqual(["execute"])
  expect(acpToolsSignatureFor(plan)).not.toBe(acpToolsSignatureFor(build))
  expect(acpToolsSignatureFor({ ...build, mode: "auto" })).toBe(acpToolsSignatureFor(build))
  expect(acpToolsSignatureFor({ ...build, codeModeEnabled: false })).toBe("pure")
})
