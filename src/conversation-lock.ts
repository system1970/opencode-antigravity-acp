import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildAgySpawnEnv } from "./acp-client.js"

export type LockResult =
  | { readonly kind: "held"; readonly fd: number } // the caller owns fd and must close it (normally through LockHold)
  | { readonly kind: "busy" } // another open file description holds this key
  | { readonly kind: "unavailable" } // Linux with usable flock, but profile or lock file is unusable: fail closed
  | { readonly kind: "unguarded" } // not Linux, or flock binary is missing/incompatible

const LOCK_DIR = path.join(".local", "state", "opencode-antigravity-acp", "locks")
const CONFLICT = 75
const HELPER_TIMEOUT_MS = 3_000
const FLOCK_PATHS = ["/usr/bin/flock", "/bin/flock"]

let warnedHelper = false

function warnHelperOnce(reason: string): void {
  if (warnedHelper) return
  warnedHelper = true
  try {
    console.warn(
      `[antigravity-acp] Linux conversation lock disabled (falling back to unguarded): ${reason}`,
    )
  } catch {}
}

/** @internal Test helper to reset the one-time flock fallback warning. */
export function resetConversationLockForTests(): void {
  warnedHelper = false
}

function findFlock(): string | undefined {
  const onPath = (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d)).map((d) => path.join(d, "flock"))
  return [...FLOCK_PATHS, ...onPath].find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile() } catch { return false } })
}

function lockFile(domain: "session" | "native", id: string): string {
  const home = buildAgySpawnEnv().HOME || os.homedir() // the profile is exactly what the child will be given
  if (!path.isAbsolute(home)) throw new Error("profile is not an absolute path")
  const dir = path.join(fs.realpathSync(home), LOCK_DIR) // symlinked profiles collapse onto one directory
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || (st.mode & 0o022) !== 0) throw new Error("lock directory is not private")
  return path.join(dir, crypto.createHash("sha256").update(`${domain}\0${id}`).digest("hex"))
}

export function closeLockFd(fd: number): void {
  try {
    fs.closeSync(fd)
  } catch {}
}

export class LockHold {
  private refs = 0
  private open = true
  private readonly held: number[]
  private readonly nativeIds = new Set<string>()
  constructor(fds: readonly number[]) {
    this.held = [...fds]
  }
  add(fd: number, nativeId?: string): void {
    if (!this.open) {
      closeLockFd(fd)
      return
    }
    this.held.push(fd)
    if (nativeId !== undefined) this.nativeIds.add(nativeId)
  }
  // A second flock on a key this hold already owns would report busy against ourselves.
  ownsNative(nativeId: string): boolean {
    return this.open && this.nativeIds.has(nativeId)
  }
  // One claim, or undefined when the last was already dropped (a closed hold is never revived). The returned function drops it, once.
  ref(): (() => void) | undefined {
    if (!this.open) return undefined
    this.refs++
    let dropped = false
    return () => {
      if (dropped) return
      dropped = true
      if (--this.refs > 0) return
      this.open = false
      for (const fd of this.held.splice(0)) closeLockFd(fd)
    }
  }
}

export function acquireConversationLock(
  domain: "session" | "native",
  id: string,
  flockPath?: string | null,
): Promise<LockResult> {
  if (process.platform !== "linux") return Promise.resolve({ kind: "unguarded" })
  const flock = flockPath === undefined ? findFlock() : (flockPath ?? undefined)
  if (!flock) {
    warnHelperOnce("flock binary not found")
    return Promise.resolve({ kind: "unguarded" })
  }
  let fd: number
  try {
    fd = fs.openSync(lockFile(domain, id), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600)
  } catch {
    return Promise.resolve({ kind: "unavailable" })
  }
  return new Promise<LockResult>((resolve) => {
    let child: ReturnType<typeof spawn> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const done = (r: LockResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (r.kind !== "held") closeLockFd(fd)
      resolve(r)
    }
    const fallback = (reason: string) => {
      if (!settled) warnHelperOnce(reason)
      done({ kind: "unguarded" })
    }
    timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL")
      } catch {}
      fallback("flock helper timed out")
    }, HELPER_TIMEOUT_MS)
    try {
      child = spawn(flock, ["-n", "-E", String(CONFLICT), "3"], { stdio: ["ignore", "ignore", "ignore", fd], env: {} })
    } catch {
      return fallback("flock binary could not be executed")
    }
    child.once("error", () => fallback("flock binary could not be executed"))
    child.once("exit", (code, signal) => {
      if (code === 0) return done({ kind: "held", fd })
      if (code === CONFLICT) return done({ kind: "busy" })
      fallback(`flock binary does not support -n -E ${CONFLICT} (exit=${code ?? signal ?? "unknown"})`)
    })
  })
}
