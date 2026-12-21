import { expect, test } from "bun:test"
import { Effect } from "effect"
import { handlePermissionRequest } from "../src/permission-bridge.js"
import { ShellBridge } from "../src/shell-bridge.js"

const shell = new ShellBridge()
const session = { sessionID: "s", mode: "default", codeModeEnabled: true }
const options = [
  { kind: "reject_once", optionId: "no" },
  { kind: "allow_once", optionId: "yes" },
]

test("native ACP requests check file locations and fall back to the title", async () => {
  const checked: string[][] = []
  const permission = { assert: ({ resources }: { resources: readonly string[] }) => {
    checked.push([...resources])
    return Effect.void
  } }
  const toolCall = { name: "edit_file", kind: "edit", title: "Edit file" }
  for (const locations of [[{ path: "a" }, { path: "b" }], []]) {
    const result = await handlePermissionRequest(permission, shell, session, { toolCall: { ...toolCall, locations }, options })
    expect(result).toEqual({ outcome: "selected", optionId: "yes" })
  }
  expect(checked).toEqual([["a", "b"], ["Edit file"]])
})

test("a native refusal selects the deny option or cancels when missing", async () => {
  const permission = { assert: () => Effect.die("denied") }
  const toolCall = { name: "run_command", kind: "execute" }
  expect(await handlePermissionRequest(permission, shell, session, { toolCall, options }))
    .toEqual({ outcome: "selected", optionId: "no" })
  expect(await handlePermissionRequest(permission, shell, session, { toolCall, options: [] }))
    .toEqual({ outcome: "cancelled" })
})

test("internal non-shell MCP calls and auto mode skip the ACP prompt", async () => {
  let checks = 0
  const permission = { assert: () => Effect.sync(() => { checks++ }) }
  for (const [mode, name] of [["default", "mcp_oc_execute"], ["auto", "read_file"]]) {
    const result = await handlePermissionRequest(permission, shell, { ...session, mode }, { toolCall: { name }, options })
    expect(result).toEqual({ outcome: "selected", optionId: "yes" })
  }
  expect(checks).toBe(0)
})
