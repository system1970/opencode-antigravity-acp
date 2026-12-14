import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AcpProcess, buildAgyChildEnv, buildAgySpawnEnv } from "../src/acp-client.js"

const SECRET_SENTINELS: NodeJS.ProcessEnv = {
  ANTHROPIC_API_KEY: "sk-ant-sentinel",
  OPENAI_API_KEY: "sk-openai-sentinel",
  GEMINI_API_KEY: "gemini-sentinel",
  GOOGLE_API_KEY: "google-sentinel",
  GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
  GOOGLE_CLOUD_PROJECT: "demo-project",
  GOOGLE_CLOUD_LOCATION: "us-central1",
  GITHUB_TOKEN: "ghp-sentinel",
  AWS_SECRET_ACCESS_KEY: "aws-sentinel",
  CUSTOM_SERVICE_SOCKET: "/tmp/service.sock",
}

const tempDirs: string[] = []
const touchedEnvKeys = [
  "ANTIGRAVITY_ACP_PRUNE_ENV",
  "ANTIGRAVITY_ACP_AUTH_METHOD",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GITHUB_TOKEN",
] as const

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeEnvEchoFakeAgy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-env-peer-"))
  tempDirs.push(dir)
  const script = path.join(dir, "fake-agy.js")
  fs.writeFileSync(
    script,
    `#!/usr/bin/env bun
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { env: process.env } }) + "\\n");
  } else if (msg.method === "authenticate") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { methodId: msg.params?.methodId, seenEnv: process.env },
    }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  )
  return script
}

describe("buildAgyChildEnv & opt-in pruned spawn env", () => {
  test("buildAgyChildEnv on POSIX keeps only HOME, PATH, locale vars and sets AGY_CLI_DISABLE_AUTO_UPDATE", () => {
    const fixture: NodeJS.ProcessEnv = {
      HOME: "/home/dev",
      PATH: "/usr/bin:/bin",
      Path: "/mixed/path",
      PATHEXT: ".COM;.EXE",
      COMSPEC: "C:\\Windows\\system32\\cmd.exe",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      USERPROFILE: "C:\\Users\\dev",
      SYSTEMROOT: "C:\\Windows",
      TEMP: "/tmp",
      TMP: "/tmp",
      LANG: "C.UTF-8",
      lang: "fr_FR.UTF-8",
      LANGUAGE: "en",
      LC_ALL: "C",
      LC_CTYPE: "en_US.UTF-8",
      lc_ctype: "C",
      LCX: "no",
      AGY_BIN: "/fake/agy",
      AGY_CLI_DISABLE_AUTO_UPDATE: "false",
      ...SECRET_SENTINELS,
    }
    const expected = {
      HOME: "/home/dev",
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      LANGUAGE: "en",
      LC_ALL: "C",
      LC_CTYPE: "en_US.UTF-8",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    }
    expect(buildAgyChildEnv(fixture, "linux")).toEqual(expected)
    expect(buildAgyChildEnv(fixture, "darwin")).toEqual(expected)
    expect(buildAgyChildEnv({}, "linux")).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" })
  })

  test("buildAgyChildEnv on win32 keeps Windows essentials case-insensitively and drops secrets/tokens", () => {
    const parent: NodeJS.ProcessEnv = {
      Path: "C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7",
      PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      windir: "C:\\Windows",
      USERPROFILE: "C:\\Users\\dev",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LocalAppData: "C:\\Users\\dev\\AppData\\Local",
      ProgramData: "C:\\ProgramData",
      TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
      tmp: "C:\\Users\\dev\\AppData\\Local\\Temp",
      HOME: "C:\\Users\\dev",
      lang: "en_US.UTF-8",
      Language: "en",
      lc_ctype: "C.UTF-8",
      LCX: "no",
      AGY_BIN: "C:\\fake\\agy.exe",
      AGY_CLI_DISABLE_AUTO_UPDATE: "false",
      agy_cli_disable_auto_update: "false",
      custom_token: "lower-token-sentinel",
      ...SECRET_SENTINELS,
    }
    const env = buildAgyChildEnv(parent, "win32")
    expect(env).toEqual({
      Path: "C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7",
      PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      windir: "C:\\Windows",
      USERPROFILE: "C:\\Users\\dev",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LocalAppData: "C:\\Users\\dev\\AppData\\Local",
      ProgramData: "C:\\ProgramData",
      TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
      tmp: "C:\\Users\\dev\\AppData\\Local\\Temp",
      HOME: "C:\\Users\\dev",
      lang: "en_US.UTF-8",
      Language: "en",
      lc_ctype: "C.UTF-8",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })
    for (const dropped of [
      "LCX",
      "AGY_BIN",
      "agy_cli_disable_auto_update",
      "custom_token",
      ...Object.keys(SECRET_SENTINELS),
    ]) {
      expect(dropped in env).toBe(false)
    }
    expect(buildAgyChildEnv({}, "win32")).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" })
  })

  test("buildAgyChildEnv on win32 deduplicates case variants and prefers exact uppercase keys", () => {
    expect(buildAgyChildEnv({ Path: "C:\\mixed", PATH: "C:\\exact" }, "win32")).toEqual({
      PATH: "C:\\exact",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })
    expect(buildAgyChildEnv({ PATH: "C:\\exact", Path: "C:\\mixed" }, "win32")).toEqual({
      PATH: "C:\\exact",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })
    expect(buildAgyChildEnv({ Path: "C:\\first", path: "C:\\second" }, "win32")).toEqual({
      Path: "C:\\first",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })
    expect(
      buildAgyChildEnv({ Path: "C:\\first", path: "C:\\second", PATH: "C:\\exact" }, "win32"),
    ).toEqual({
      PATH: "C:\\exact",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })
    expect(buildAgyChildEnv({ PATH: undefined, Path: "C:\\mixed" }, "win32")).toEqual({
      Path: "C:\\mixed",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })
  })

  test("buildAgySpawnEnv prunes only when ANTIGRAVITY_ACP_PRUNE_ENV=1 and preserves only the selected auth mode's required vars", () => {
    const base: NodeJS.ProcessEnv = {
      HOME: "/home/dev",
      PATH: "/usr/bin",
      OTHER: "keep",
      ...SECRET_SENTINELS,
    }
    // Unset or non-"1" keeps default behavior (passes OTHER and non-OAuth vars)
    const defaultEnv = buildAgySpawnEnv({ ...base, ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" }, "linux")
    expect(defaultEnv.OTHER).toBe("keep")
    expect(defaultEnv.ANTHROPIC_API_KEY).toBe("sk-ant-sentinel")

    const offEnv = buildAgySpawnEnv(
      { ...base, ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal", ANTIGRAVITY_ACP_PRUNE_ENV: "0" },
      "linux",
    )
    expect(offEnv.OTHER).toBe("keep")

    // Explicit oauth-personal / oauth-business: drop ALL credentials including GEMINI_API_KEY & ADC
    for (const oauthMode of ["oauth-personal", "oauth-business"] as const) {
      const prunedOAuth = buildAgySpawnEnv(
        { ...base, ANTIGRAVITY_ACP_PRUNE_ENV: "1", ANTIGRAVITY_ACP_AUTH_METHOD: oauthMode },
        "linux",
      )
      expect(prunedOAuth).toEqual({
        HOME: "/home/dev",
        PATH: "/usr/bin",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      })
    }

    // gemini-api-key (explicit or auto-selected via GEMINI_API_KEY): forwards only GEMINI_API_KEY
    const prunedKeyExplicit = buildAgySpawnEnv(
      { ...base, ANTIGRAVITY_ACP_PRUNE_ENV: "1", ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key" },
      "linux",
    )
    expect(prunedKeyExplicit).toEqual({
      HOME: "/home/dev",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "gemini-sentinel",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })

    const prunedKeyImplicit = buildAgySpawnEnv(
      { ...base, ANTIGRAVITY_ACP_PRUNE_ENV: "1" },
      "linux",
    )
    expect(prunedKeyImplicit).toEqual({
      HOME: "/home/dev",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "gemini-sentinel",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })

    // agent-platform: forwards only GOOGLE_CLOUD_PROJECT, GOOGLE_CLOUD_LOCATION, GOOGLE_APPLICATION_CREDENTIALS
    const prunedPlatform = buildAgySpawnEnv(
      { ...base, ANTIGRAVITY_ACP_PRUNE_ENV: "1", ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform" },
      "linux",
    )
    expect(prunedPlatform).toEqual({
      HOME: "/home/dev",
      PATH: "/usr/bin",
      GOOGLE_CLOUD_PROJECT: "demo-project",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })

    // Windows case-insensitive opt-in + auth mode lookup
    const prunedWin = buildAgySpawnEnv(
      {
        Path: "C:\\Windows\\System32",
        PATHEXT: ".EXE",
        antigravity_acp_prune_env: "1",
        antigravity_acp_auth_method: "agent-platform",
        google_cloud_project: "win-proj",
        google_application_credentials: "C:\\creds.json",
        OTHER: "drop",
        ...SECRET_SENTINELS,
        GOOGLE_CLOUD_PROJECT: undefined,
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
      },
      "win32",
    )
    expect(prunedWin).toEqual({
      Path: "C:\\Windows\\System32",
      PATHEXT: ".EXE",
      GOOGLE_CLOUD_PROJECT: "win-proj",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: "C:\\creds.json",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    })

    // On POSIX, lowercase antigravity_acp_prune_env does not activate pruning
    const lowercaseLinux = buildAgySpawnEnv(
      { ...base, antigravity_acp_prune_env: "1" },
      "linux",
    )
    expect(lowercaseLinux.OTHER).toBe("keep")
  })

  test("AcpProcess spawn + authenticate forwards exact required auth vars and drops unrelated secrets for each supported mode", async () => {
    const script = makeEnvEchoFakeAgy()
    const saved: Record<string, string | undefined> = {}
    for (const k of touchedEnvKeys) saved[k] = process.env[k]

    const runCase = async (
      overrides: Record<string, string | undefined>,
      expectedMethod: string,
      expectedKeys: Record<string, string | undefined>,
    ) => {
      for (const k of touchedEnvKeys) delete process.env[k]
      process.env.ANTIGRAVITY_ACP_PRUNE_ENV = "1"
      process.env.ANTHROPIC_API_KEY = "sk-ant-sentinel"
      process.env.GITHUB_TOKEN = "ghp-sentinel"
      process.env.GOOGLE_API_KEY = "google-sentinel"
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      const proc = new AcpProcess({ cwd: "/tmp", binaryPath: script })
      try {
        await proc.initialize()
        const auth = await proc.authenticate()
        expect(auth.methodId).toBe(expectedMethod)
        const seen = auth.seenEnv as Record<string, string | undefined>
        expect(seen.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
        expect(seen.ANTHROPIC_API_KEY).toBeUndefined()
        expect(seen.GITHUB_TOKEN).toBeUndefined()
        expect(seen.GOOGLE_API_KEY).toBeUndefined()
        for (const [k, v] of Object.entries(expectedKeys)) {
          expect(seen[k]).toBe(v)
        }
      } finally {
        await proc.dispose()
      }
    }

    try {
      await runCase(
        {
          ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
          GEMINI_API_KEY: "gemini-sentinel",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
        },
        "oauth-personal",
        {
          GEMINI_API_KEY: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          GOOGLE_CLOUD_PROJECT: undefined,
          GOOGLE_CLOUD_LOCATION: undefined,
        },
      )
      await runCase(
        {
          ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business",
          GEMINI_API_KEY: "gemini-sentinel",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
        },
        "oauth-business",
        {
          GEMINI_API_KEY: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          GOOGLE_CLOUD_PROJECT: undefined,
          GOOGLE_CLOUD_LOCATION: undefined,
        },
      )
      await runCase(
        {
          ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
          GEMINI_API_KEY: "gemini-sentinel",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
        },
        "gemini-api-key",
        {
          GEMINI_API_KEY: "gemini-sentinel",
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          GOOGLE_CLOUD_PROJECT: undefined,
          GOOGLE_CLOUD_LOCATION: undefined,
        },
      )
      await runCase(
        {
          ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
          GEMINI_API_KEY: "gemini-sentinel",
          GOOGLE_CLOUD_PROJECT: "demo-project",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
        },
        "agent-platform",
        {
          GEMINI_API_KEY: undefined,
          GOOGLE_CLOUD_PROJECT: "demo-project",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
        },
      )
    } finally {
      for (const k of touchedEnvKeys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })
})
