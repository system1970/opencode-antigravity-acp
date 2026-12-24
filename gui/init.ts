import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type AcpMode = "auto" | "accept-edits" | "default" | "plan"

interface AcpSessionState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
}

const ACP_PROVIDER_ID = "antigravity-acp"
const ERROR_BACKOFF_MS = 10_000
const MENU_FRESH_MS = 2_500

const MODE_LABELS: Record<AcpMode, string> = {
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan",
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: AcpMode
  readonly label: string
  readonly detail: string
}> = [
  { id: "auto", label: "Auto", detail: "Approves edits and shell commands automatically." },
  {
    id: "accept-edits",
    label: "Accept edits",
    detail: "Approves file edits; prompts before shell commands.",
  },
  { id: "default", label: "Ask", detail: "Prompts before file edits and shell commands." },
  { id: "plan", label: "Plan", detail: "Creates a plan before executing changes." },
]

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

type Tone = "success" | "warning" | "danger" | "accent"

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")

  let disposed = false
  let rev = 0
  const redraw = ctx.CreateSignal()
  let pill: { Refresh(): void } = { Refresh() {} }

  const states = new Map<string, AcpSessionState>()
  const loaded = new Set<string>()
  const inFlight = new Set<string>()
  const failedAt = new Map<string, number>()
  const warmedSessions = new Set<string>()
  const startingPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const startingPollAttempts = new Map<string, number>()
  const requestGen = new Map<string, number>()
  const appliedGen = new Map<string, number>()
  const fetchStatePromises = new Map<string, Promise<void>>()
  const lastDirectory = new Map<string, string>()
  const lastRpcError = new Map<string, string>()

  // Popover-local UI state (keyed by sessionID).
  const modeSaving = new Map<string, AcpMode | null>()
  const codeModeSaving = new Map<string, boolean>()
  const reloading = new Map<string, boolean>()
  const actionError = new Map<string, string | null>()
  const menuNow = new Map<string, number>()
  const menuTicker = new Map<string, ReturnType<typeof setInterval>>()

  let lastMenuKey = ""
  let lastMenuRenderAt = 0
  let currentSessionID = ""

  const bump = () => {
    rev += 1
    redraw.Fire()
  }

  const getState = (sessionID: string) => states.get(sessionID)

  const clearMenuTicker = (sessionID?: string) => {
    if (sessionID) {
      const t = menuTicker.get(sessionID)
      if (t) clearInterval(t)
      menuTicker.delete(sessionID)
      return
    }
    for (const t of menuTicker.values()) clearInterval(t)
    menuTicker.clear()
  }

  const nextGen = (sessionID: string): number => {
    const g = (requestGen.get(sessionID) ?? 0) + 1
    requestGen.set(sessionID, g)
    return g
  }

  const updateSessionState = (sessionID: string, next: AcpSessionState, gen?: number) => {
    if (disposed) return
    if (gen !== undefined) {
      const applied = appliedGen.get(sessionID) ?? 0
      if (gen < applied) return
      appliedGen.set(sessionID, gen)
    } else {
      appliedGen.set(sessionID, requestGen.get(sessionID) ?? 0)
    }

    const prev = states.get(sessionID)
    states.set(sessionID, next)
    loaded.add(sessionID)
    failedAt.delete(sessionID)
    lastRpcError.delete(sessionID)

    if (prev?.starting && !next.starting && !next.connected) {
      warmedSessions.delete(sessionID)
    }
    if (!next.starting) startingPollAttempts.delete(sessionID)
    if (next.starting && !disposed) {
      scheduleStartingPoll(sessionID, lastDirectory.get(sessionID))
    }

    const changed =
      !prev ||
      prev.mode !== next.mode ||
      prev.codeModeEnabled !== next.codeModeEnabled ||
      prev.starting !== next.starting ||
      prev.connected !== next.connected ||
      prev.busy !== next.busy ||
      prev.modelCount !== next.modelCount ||
      prev.relayedToolCount !== next.relayedToolCount ||
      prev.lastError !== next.lastError ||
      prev.cooldownUntil !== next.cooldownUntil
    if (changed) {
      bump()
      pill.Refresh()
    }
  }

  function unwrapRpc<T>(json: any): T {
    if (json !== null && typeof json === "object" && "output" in json) {
      return json.output as T
    }
    return json as T
  }

  async function rpcState(method: string, input: Record<string, unknown>, directory?: string): Promise<AcpSessionState> {
    const res = await Server.RpcAsync<AcpSessionState, Record<string, unknown>>("antigravity-acp", method, input, {
      directory,
      timeout: 30,
    })
    if (!res.ok) throw new Error(res.error || res.text || "RPC failed")
    return unwrapRpc<AcpSessionState>(res.json)
  }

  async function rpcReload(directory?: string): Promise<{ modelCount: number }> {
    const res = await Server.RpcAsync<{ modelCount: number }, Record<string, unknown>>("antigravity-acp", "reloadModels", {}, {
      directory,
      timeout: 30,
    })
    if (!res.ok) throw new Error(res.error || res.text || "RPC failed")
    const out = unwrapRpc<{ modelCount?: number }>(res.json)
    return { modelCount: typeof out?.modelCount === "number" ? out.modelCount : 0 }
  }

  async function fetchState(sessionID: string, directory?: string, force = false): Promise<void> {
    if (!sessionID || disposed) return
    if (directory) lastDirectory.set(sessionID, directory)
    if (!force) {
      if (loaded.has(sessionID) || inFlight.has(sessionID)) return
      const lastFail = failedAt.get(sessionID)
      if (lastFail !== undefined && Date.now() - lastFail < ERROR_BACKOFF_MS) return
    }

    const gen = nextGen(sessionID)
    inFlight.add(sessionID)
    const p: Promise<void> = (async () => {
      try {
        const next = await rpcState("getState", { sessionID }, directory)
        if (disposed) return
        updateSessionState(sessionID, next, gen)
      } catch (err) {
        if (disposed) return
        failedAt.set(sessionID, Date.now())
        lastRpcError.set(sessionID, fmtErr(err))
        bump()
        pill.Refresh()
      } finally {
        inFlight.delete(sessionID)
      }
    })()

    fetchStatePromises.set(sessionID, p)
    p.finally(() => {
      if (fetchStatePromises.get(sessionID) === p) fetchStatePromises.delete(sessionID)
    }).catch(() => {})
    return p
  }

  // Every RPC must start inside a tracked async context: task.spawn, an async
  // handler, or a signal callback. Microtasks/deferred calls lose that context.
  function startFetch(sessionID: string, directory?: string, force = false) {
    if (!sessionID || disposed) return
    task.spawn(async () => {
      if (disposed) return
      await fetchState(sessionID, directory, force)
    })
  }

  function scheduleInitialFetch(sessionID: string, directory?: string) {
    if (!sessionID || disposed || loaded.has(sessionID) || inFlight.has(sessionID)) return
    const lastFail = failedAt.get(sessionID)
    if (lastFail !== undefined && Date.now() - lastFail < ERROR_BACKOFF_MS) return
    task.spawn(async () => {
      if (disposed) return
      await fetchState(sessionID, directory, false)
    })
  }

  function warmAcpSession(sessionID: string, directory?: string) {
    if (!sessionID || disposed) return
    if (directory) lastDirectory.set(sessionID, directory)
    if (warmedSessions.has(sessionID)) {
      const cur = getState(sessionID)
      if (cur?.connected || cur?.starting) return
      warmedSessions.delete(sessionID)
    }
    warmedSessions.add(sessionID)
    const gen = nextGen(sessionID)
    task.spawn(async () => {
      try {
        if (disposed) return
        const next = await rpcState("warmSession", { sessionID }, directory)
        if (disposed) return
        if (!next.starting && !next.connected) {
          warmedSessions.delete(sessionID)
        }
        updateSessionState(sessionID, next, gen)
      } catch (err) {
        warmedSessions.delete(sessionID)
        if (!disposed && !lastRpcError.has(sessionID)) {
          lastRpcError.set(sessionID, fmtErr(err))
          bump()
        }
      }
    })
  }

  function scheduleStartingPoll(sessionID: string, directory?: string) {
    if (!sessionID || disposed || startingPollTimers.has(sessionID)) return
    const attempts = startingPollAttempts.get(sessionID) ?? 0
    startingPollAttempts.set(sessionID, attempts + 1)
    const delay = Math.min(1500 * Math.pow(2, attempts), 12000)
    const timer = setTimeout(() => {
      startingPollTimers.delete(sessionID)
      if (disposed) return
      const cur = getState(sessionID)
      if (!cur?.starting) {
        startingPollAttempts.delete(sessionID)
        return
      }
      task.spawn(async () => {
        if (disposed) return
        const run = () => fetchState(sessionID, directory ?? lastDirectory.get(sessionID), true)
        const inFlightPoll = fetchStatePromises.get(sessionID)
        const after: Promise<void> = inFlightPoll ? inFlightPoll.then(run, run) : run()
        try {
          await after
        } catch {}
        if (disposed) return
        const latest = getState(sessionID)
        if (latest?.starting) scheduleStartingPoll(sessionID, directory ?? lastDirectory.get(sessionID))
      })
    }, delay)
    startingPollTimers.set(sessionID, timer)
  }

  function currentSessionTarget() {
    const cur = Sessions.Routed()
    if (!cur) return undefined
    return { sessionID: cur.id, directory: cur.directory }
  }

  function activeMode(sessionID: string): AcpMode {
    return getState(sessionID)?.mode ?? "auto"
  }

  function codeModeEnabled(sessionID: string): boolean {
    return getState(sessionID)?.codeModeEnabled ?? true
  }

  function cooldownSeconds(sessionID: string, now: number): number {
    const until = getState(sessionID)?.cooldownUntil
    if (!until) return 0
    const rem = until - now
    return rem > 0 ? Math.ceil(rem / 1000) : 0
  }

  function dotState(sessionID: string, now: number): "busy" | "cooldown" | "error" | "connected" | "idle" {
    const st = getState(sessionID)
    if (st?.busy) return "busy"
    if (st?.starting) return "busy"
    if (cooldownSeconds(sessionID, now) > 0) return "cooldown"
    if (st?.lastError) return "error"
    if (st?.connected) return "connected"
    return "idle"
  }

  function statusText(sessionID: string, now: number): string {
    const st = getState(sessionID)
    if (st?.busy) return "Running"
    if (st?.starting) return "Starting..."
    const secs = cooldownSeconds(sessionID, now)
    if (secs > 0) return `Cooldown · ${secs}s`
    if (st?.lastError) return "Error"
    if (st?.connected) return "Connected"
    return "Standby"
  }

  function bridgeBadgeText(sessionID: string): string {
    const st = getState(sessionID)
    if (!st) return "Code Mode"
    if (st.codeModeEnabled) return st.relayedToolCount > 0 ? `Code Mode (${st.relayedToolCount})` : "Code Mode"
    return "Pure ACP"
  }

  function ensureMenuTicker(sessionID: string) {
    if (disposed || menuTicker.has(sessionID)) return
    const id = setInterval(() => {
      if (disposed) {
        clearMenuTicker(sessionID)
        return
      }
      const stale = Date.now() - lastMenuRenderAt > MENU_FRESH_MS
      const until = getState(sessionID)?.cooldownUntil ?? 0
      if (stale || until <= Date.now()) {
        clearMenuTicker(sessionID)
        if (!stale) {
          bump()
          pill.Refresh()
        }
        return
      }
      menuNow.set(sessionID, Date.now())
      bump()
    }, 1000)
    menuTicker.set(sessionID, id)
  }

  function noteMenuRender(sessionID: string, directory: string) {
    const now = Date.now()
    const key = sessionID + "\n" + directory
    const fresh = key !== lastMenuKey || now - lastMenuRenderAt > MENU_FRESH_MS
    lastMenuKey = key
    lastMenuRenderAt = now
    lastDirectory.set(sessionID, directory)

    if (fresh) {
      actionError.delete(sessionID)
      modeSaving.delete(sessionID)
      codeModeSaving.delete(sessionID)
      reloading.delete(sessionID)
      menuNow.set(sessionID, now)
      clearMenuTicker()
      startFetch(sessionID, directory, true)
    }

    const until = getState(sessionID)?.cooldownUntil ?? 0
    if (until > Date.now()) {
      menuNow.set(sessionID, Date.now())
      ensureMenuTicker(sessionID)
    } else {
      clearMenuTicker(sessionID)
    }
  }

  async function selectMode(sessionID: string, directory: string, mode: AcpMode) {
    if (disposed) return
    if (modeSaving.get(sessionID) || activeMode(sessionID) === mode) return
    actionError.set(sessionID, null)
    modeSaving.set(sessionID, mode)
    bump()
    const gen = nextGen(sessionID)
    try {
      const next = await rpcState("setMode", { sessionID, mode }, directory)
      if (disposed) return
      updateSessionState(sessionID, next, gen)
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        modeSaving.set(sessionID, null)
        bump()
      }
    }
  }

  async function selectCodeMode(sessionID: string, directory: string, nextCodeMode: boolean) {
    if (disposed) return
    if (codeModeSaving.get(sessionID) || codeModeEnabled(sessionID) === nextCodeMode) return
    actionError.set(sessionID, null)
    codeModeSaving.set(sessionID, true)
    bump()
    const gen = nextGen(sessionID)
    try {
      const next = await rpcState("setCodeMode", { sessionID, codeModeEnabled: nextCodeMode }, directory)
      if (disposed) return
      updateSessionState(sessionID, next, gen)
      Toast.Success("ACP mode updated", nextCodeMode
        ? "Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)"
        : "Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)")
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        codeModeSaving.set(sessionID, false)
        bump()
      }
    }
  }

  async function handleReloadModels(sessionID: string, directory: string) {
    if (disposed || reloading.get(sessionID)) return
    actionError.set(sessionID, null)
    reloading.set(sessionID, true)
    bump()
    try {
      const res = await rpcReload(directory)
      if (disposed) return
      startFetch(sessionID, directory, true)
      Toast.Success("Antigravity models refreshed", `${res.modelCount} models available`)
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        reloading.set(sessionID, false)
        bump()
      }
    }
  }

  function renderMenuBody(sessionID: string, directory: string): any {
    const now = menuNow.get(sessionID) ?? Date.now()
    const st = getState(sessionID)
    const mode = activeMode(sessionID)
    const codeMode = codeModeEnabled(sessionID)
    const savingMode = modeSaving.get(sessionID) ?? null
    const savingCode = codeModeSaving.get(sessionID) === true
    const busyReload = reloading.get(sessionID) === true
    const err = actionError.get(sessionID) ?? null
    const secs = cooldownSeconds(sessionID, now)
    const dot = dotState(sessionID, now)
    const status = statusText(sessionID, now)
    const badge = bridgeBadgeText(sessionID)

    const rpcErr = lastRpcError.get(sessionID) ?? null
    const alert = err
      ? { tone: "danger" as const, text: err, icon: "circle-exclamation" as const }
      : secs > 0
        ? {
            tone: "warning" as const,
            icon: "warning" as const,
            text: `Circuit breaker paused requests for ${secs}s after upstream API error${st?.lastError ? `: ${st.lastError}` : "."}`,
          }
        : st?.lastError
          ? { tone: "danger" as const, text: st.lastError, icon: "circle-exclamation" as const }
          : rpcErr
            ? { tone: "danger" as const, text: rpcErr, icon: "circle-exclamation" as const }
            : null

    const dotColor =
      dot === "connected" ? "status-success"
      : dot === "busy" ? "status-info"
      : dot === "cooldown" ? "status-warning"
      : dot === "error" ? "status-danger"
      : "text-faint"

    const alertFill = alert?.tone === "warning" ? "status-warning-bg" : "status-danger-bg"
    const alertBorder = alert?.tone === "warning" ? "status-warning" : "status-danger"
    const alertText = alert?.tone === "warning" ? "status-warning" : "status-danger"

    const modeMeta = MODE_OPTIONS.find((m) => m.id === mode) ?? MODE_OPTIONS[0]

    const purePressed = !codeMode
    const codePressed = codeMode
    const pureLoading = savingCode && codeMode
    const codeLoading = savingCode && !codeMode

    const children: any[] = []

    children.push(
      ui.row({
        key: "status",
        gap: 8,
        align: "center",
        justify: "between",
        pad: 8,
        radius: 7,
        fill: "bg-base",
        border: "border-weak",
      }, [
        ui.row({ key: "status-main", gap: 7, align: "center", grow: 1, minW: 0 }, [
          ui.box({ key: "dot", w: 7, h: 7, radius: 999, fill: dotColor, shrink: false }),
          ui.text(status, { key: "status-text", size: 12, weight: 530, color: "text-base", truncate: true, grow: 1 }),
        ]),
        ui.row({ key: "chips", gap: 4, align: "center", shrink: false }, [
          ui.badge({ key: "bridge-badge", text: badge, variant: "neutral" }),
        ]),
      ]),
    )

    if (alert) {
      children.push(
        ui.row({
          key: "alert",
          gap: 7,
          align: "start",
          pad: 8,
          radius: 7,
          fill: alertFill,
          border: alertBorder,
          role: "alert",
          label: alert.text,
        }, [
          ui.icon(alert.icon, { key: "alert-icon", size: 14, color: alertText, mt: 1 }),
          ui.text(alert.text, { key: "alert-text", size: 12, color: alertText, lineHeight: 16, maxLines: 3, grow: 1, wrap: true }),
        ]),
      )
    }

    children.push(
      ui.col({ key: "mode-sec", gap: 6 }, [
        ui.row({ key: "mode-head", align: "center", justify: "between", gap: 8 }, [
          ui.text("Approval mode", { key: "mode-title", size: 11, weight: 530, color: "text-faint", selectable: false }),
        ]),
        ui.box({ key: "mode-grid", cols: 2, gap: 5 }, MODE_OPTIONS.map((opt) => {
          const selected = mode === opt.id
          const saving = savingMode === opt.id
          return ui.button({
            key: "mode-" + opt.id,
            text: opt.label,
            icon: !saving && selected ? "check-small" : undefined,
            loading: saving,
            disabled: savingMode !== null,
            pressed: selected,
            variant: selected ? "neutral" : "ghost",
            size: "small",
            onPress: () => {
              task.spawn(async () => {
                await selectMode(sessionID, directory, opt.id)
              })
            },
          })
        })),
        ui.text(modeMeta.detail, { key: "mode-hint", size: 11, color: "text-muted", lineHeight: 15, wrap: true }),
      ]),
    )

    children.push(
      ui.col({ key: "bridge-sec", gap: 6 }, [
        ui.row({ key: "bridge-head", align: "center", justify: "between", gap: 8 }, [
          ui.text("ACP mode", { key: "bridge-title", size: 11, weight: 530, color: "text-faint", selectable: false }),
          ui.text(badge, { key: "bridge-badge-text", size: 11, color: "text-muted" }),
        ]),
        ui.box({ key: "bridge-grid", cols: 2, gap: 5 }, [
          ui.button({
            key: "bridge-pure",
            text: "Pure ACP",
            loading: pureLoading,
            disabled: savingCode,
            pressed: purePressed,
            variant: purePressed ? "neutral" : "ghost",
            size: "small",
            onPress: () => {
              task.spawn(async () => {
                await selectCodeMode(sessionID, directory, false)
              })
            },
          }),
          ui.button({
            key: "bridge-code",
            text: "+ Code Mode",
            loading: codeLoading,
            disabled: savingCode,
            pressed: codePressed,
            variant: codePressed ? "neutral" : "ghost",
            size: "small",
            onPress: () => {
              task.spawn(async () => {
                await selectCodeMode(sessionID, directory, true)
              })
            },
          }),
        ]),
        ui.text(
          codeMode
            ? "Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context)."
            : "Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context).",
          { key: "bridge-hint", size: 11, color: "text-muted", lineHeight: 15, wrap: true },
        ),
      ]),
    )

    children.push(
      ui.col({ key: "actions", gap: 6, pt: 2 }, [
        ui.divider({ key: "actions-divider" }),
        ui.button({
          key: "reload-models",
          text: `Models (${st?.modelCount ?? 9})`,
          icon: "refresh",
          loading: busyReload,
          disabled: busyReload,
          variant: "neutral",
          size: "small",
          w: "100%",
          onPress: () => {
            task.spawn(async () => {
              await handleReloadModels(sessionID, directory)
            })
          },
        }),
      ]),
    )

    return ui.col({ key: "agy-pop", gap: 10, px: 4, py: 4, minW: 280, maxW: 360 }, children)
  }

  function ensureSession(sessionID: string, directory?: string) {
    if (!sessionID || disposed) return
    if (directory) lastDirectory.set(sessionID, directory)
    scheduleInitialFetch(sessionID, directory)
    warmAcpSession(sessionID, directory)
  }

  function attachSession(session: any) {
    const id = session && typeof session.id === "string" ? session.id : ""
    if (!id) {
      currentSessionID = ""
      return
    }
    currentSessionID = id
    const dir = typeof session.directory === "string" ? session.directory : undefined
    if (dir) lastDirectory.set(id, dir)
    if (Composer.Model()?.providerId === ACP_PROVIDER_ID) {
      ensureSession(id, dir)
    }
  }

  function ensureForComposer() {
    if (disposed) return
    if (Composer.Model()?.providerId !== ACP_PROVIDER_ID) return
    const routed = Sessions.Routed()
    if (!routed) return
    const dir = Composer.Directory() || routed.directory
    ensureSession(routed.id, dir)
  }

  pill = ctx.AddComposerPill({
    id: "controls",
    order: -10,
    show(props) {
      const model = Composer.Model()
      if (model?.providerId !== ACP_PROVIDER_ID) return null

      const sessionID = props.sessionId
      const directory = props.directory
      if (!sessionID) return null

      lastDirectory.set(sessionID, directory)
      if (loaded.has(sessionID) || inFlight.has(sessionID)) {
        // State is already being fetched; show renders purely from cached state.
      }

      const st = getState(sessionID)
      const mode = st?.mode ?? "auto"
      const cooldownActive = Boolean(st?.cooldownUntil && st.cooldownUntil > Date.now())

      if (st?.starting) {
        scheduleStartingPoll(sessionID, directory)
      }

      let label = `ACP · ${MODE_LABELS[mode]}`
      let tone: Tone | undefined
      if (st?.busy) {
        label = `ACP · ${MODE_LABELS[mode]} · Running`
        tone = "success"
      } else if (st?.starting) {
        label = `ACP · ${MODE_LABELS[mode]} · Starting...`
      } else if (cooldownActive) {
        label = "ACP · Cooldown"
        tone = "warning"
      } else if (st?.lastError) {
        label = `ACP · ${MODE_LABELS[mode]} · Error`
        tone = "danger"
      } else if (st?.connected) {
        label = `ACP · ${MODE_LABELS[mode]} · Connected`
        tone = "success"
      }

      const rpcErr = lastRpcError.get(sessionID)
      return {
        icon: "brain",
        label,
        title: rpcErr ? `Antigravity ACP — ${rpcErr}` : "Antigravity ACP",
        tone,
      }
    },
    renderMenu(view, props) {
      const sessionID = props.sessionId
      const directory = props.directory
      if (!sessionID) return null
      noteMenuRender(sessionID, directory)
      const ver = String(redraw.Version()) + ":" + String(rev)
      return view.Memo("agy-menu-" + sessionID, ver, () => renderMenuBody(sessionID, directory))
    },
  })

  ctx.AddCommand({
    id: "reset",
    title: "Antigravity ACP: Reset Session",
    section: "session",
    slash: { name: "agy-reset" },
    async run() {
      const target = currentSessionTarget()
      if (!target) return false
      const gen = nextGen(target.sessionID)
      try {
        const next = await rpcState("resetSession", { sessionID: target.sessionID }, target.directory)
        if (disposed) return
        updateSessionState(target.sessionID, next, gen)
        Toast.Success("Antigravity ACP session reset")
      } catch (err) {
        if (disposed) return
        Toast.Error("Antigravity ACP reset failed", fmtErr(err))
      }
    },
  })

  ctx.AddCommand({
    id: "reload",
    title: "Antigravity ACP: Reload Models",
    section: "model",
    slash: { name: "agy-reload" },
    async run() {
      const target = currentSessionTarget()
      try {
        const res = await rpcReload(target?.directory)
        if (target && !disposed) startFetch(target.sessionID, target.directory, true)
        Toast.Success("Antigravity models refreshed", `${res.modelCount} models available`)
      } catch (err) {
        if (disposed) return
        Toast.Error("Antigravity models reload failed", fmtErr(err))
      }
    },
  })

  // Session and model changes are the safe points to fetch/warm the ACP session.
  Sessions.RoutedChanged.Connect((session: any) => {
    attachSession(session)
  })
  Composer.PickerChanged.Connect(() => {
    ensureForComposer()
  })
  Server.Connected.Connect((up: boolean) => {
    if (up) {
      ensureForComposer()
      const routed = Sessions.Routed()
      if (routed) attachSession(routed)
    }
  })
  attachSession(Sessions.Routed())

  ctx.Disposing.Connect((reason) => {
    disposed = true
    clearMenuTicker()
    for (const t of startingPollTimers.values()) clearTimeout(t)
    startingPollTimers.clear()
    startingPollAttempts.clear()
    states.clear()
    loaded.clear()
    inFlight.clear()
    failedAt.clear()
    warmedSessions.clear()
    requestGen.clear()
    appliedGen.clear()
    fetchStatePromises.clear()
    lastDirectory.clear()
    lastRpcError.clear()
    modeSaving.clear()
    codeModeSaving.clear()
    reloading.clear()
    actionError.clear()
    menuNow.clear()
    lastMenuKey = ""
    lastMenuRenderAt = 0
    currentSessionID = ""
    void reason
  })
})
