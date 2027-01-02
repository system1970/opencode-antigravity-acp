# opencode-antigravity-acp

## Scope & Boundaries
- OpenCode plugin (`@opencode/plugin` peer) driving the official local `agy acp --stdio --process-per-session` stdio JSON-RPC server.
- Source in `src/` (exports `.` -> `./src/index.ts`, `./rpc` -> `./src/rpc.ts`, `./gui-experimental` -> `./dist/gui-experimental.cjs`), built with Vite + SolidJS + TypeScript, tested with Bun.

## Invariants (Never Break)
- Never extract OAuth tokens, spoof IDE/API headers, or replay private HTTP endpoints; only spawn the official local `agy acp` binary + official `authenticate` methods (`oauth-personal`, `gemini-api-key`, `agent-platform`).
- Do not inject outer-harness system prompts (`input.system = []`) or replay foreign tool/reasoning state across model switches (use the plain-text handoff capped at 16k).
- Preserve the 429/quota fail-fast circuit breaker (halt on attempt #1, 60s persisted cooldown) and reject late/queued relay calls after a prompt settles.
- Keep `windowsHide` set when spawning `agy acp` on Windows.

## Commands
- Typecheck: `npm run typecheck` (`tsc --noEmit`)
- Test: `npm test` (`bun test`)
- Build: `npm run build` (`vite build`)

## Active Focus
- Current branch `feat/disable-title-sync-env`: disabling `session_info_update` title sync via `ANTIGRAVITY_ACP_TITLE_SYNC=off`.

## Deep Docs (Read Only When Relevant)
- `README.md` — ToS compliance, auth boundaries, Code Mode vs Pure ACP, and preamble docs
- `docs/decisions/` — architecture decision records
