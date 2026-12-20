import os from "node:os"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import childProcess from "node:child_process"
import { KIMI_CLI_VERSION, USER_AGENT } from "./constants.ts"

// kimi-cli persists its device id at `~/.kimi/device_id` as a plain UUIDv4
// hex string (no dashes). We intentionally share the same path so users who
// also run the real kimi CLI keep a single stable fingerprint. See
// research/kimi-cli/src/kimi_cli/auth/oauth.py (get_device_id).
const DEVICE_ID_DIR = path.join(os.homedir(), ".kimi")
const DEVICE_ID_PATH = path.join(DEVICE_ID_DIR, "device_id")

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function getDeviceId(): string {
  ensureDir(DEVICE_ID_DIR)
  if (fs.existsSync(DEVICE_ID_PATH)) {
    const existing = fs.readFileSync(DEVICE_ID_PATH, "utf8").trim()
    if (existing) return existing
  }
  const id = crypto.randomUUID().replace(/-/g, "")
  fs.writeFileSync(DEVICE_ID_PATH, id, { mode: 0o600 })
  return id
}

// Non-ASCII characters in HTTP headers will be rejected by Node's undici
// fetch (`TypeError: Invalid character in header content`). kimi-cli strips
// non-ASCII bytes in oauth._ascii_header_value; we do the same while also
// dropping control characters to stay within Node's header rules.
export function asciiHeaderValue(value: string, fallback = "unknown"): string {
  const sanitized = value.replace(/[^\x20-\x7e]/g, "").trim()
  return sanitized || fallback
}

let cachedMacVersion: string | undefined

function macProductVersion(): string | undefined {
  if (process.platform !== "darwin") return undefined
  if (cachedMacVersion !== undefined) return cachedMacVersion || undefined
  try {
    cachedMacVersion = childProcess.execFileSync("sw_vers", ["-productVersion"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    cachedMacVersion = ""
  }
  return cachedMacVersion || undefined
}

/**
 * Mirrors kimi-cli's `_device_model()` logic in research/kimi-cli/src/
 * kimi_cli/auth/oauth.py, including the Darwin/Windows special cases.
 */
export function kimiDeviceModel(input?: {
  system?: string
  release?: string
  machine?: string
  macVersion?: string
}) {
  const system = input?.system ?? os.type()
  const release = input?.release ?? os.release()
  const machine = input?.machine ?? os.machine?.() ?? os.arch()
  // Python's platform.machine() reports AMD64/ARM64 on Windows, whereas
  // Node's os.machine() follows the Unix spellings x86_64/aarch64.
  const normalizedMachine =
    system === "Windows_NT" && /^(x86_64|x64)$/i.test(machine)
      ? "AMD64"
      : system === "Windows_NT" && /^(aarch64|arm64)$/i.test(machine)
        ? "ARM64"
        : machine

  if (system === "Darwin") {
    const version = input?.macVersion ?? macProductVersion() ?? release
    if (version && machine) return `macOS ${version} ${machine}`
    if (version) return `macOS ${version}`
    return `macOS ${machine}`.trim()
  }

  if (system === "Windows_NT") {
    const parts = release.split(".")
    const build = Number(parts[2] ?? "")
    const label = parts[0] === "10" ? (Number.isFinite(build) && build >= 22000 ? "11" : "10") : release
    if (label && normalizedMachine) return `Windows ${label} ${normalizedMachine}`
    if (label) return `Windows ${label}`
    return `Windows ${normalizedMachine}`.trim()
  }

  if (system) {
    if (release && machine) return `${system} ${release} ${machine}`
    if (release) return `${system} ${release}`
    return `${system} ${machine}`.trim()
  }

  return "Unknown"
}

/**
 * Builds the 7 X-Msh-* / UA headers kimi-cli sends on every request.
 *
 * Values mirror research/kimi-cli/src/kimi_cli/auth/oauth.py → _common_headers
 * and _device_model. Deviations cause Moonshot's backend to 403 with
 * "access_terminated_error: Kimi For Coding is currently only available for
 * Coding Agents". Node equivalents:
 *   - platform.system()  → os.type()     ("Linux"/"Darwin"/"Windows_NT")
 *   - platform.release() → os.release()
 *   - platform.machine() → os.machine?.(), normalized to Python's Windows names
 *   - platform.version() → os.release() on Windows; os.version() elsewhere
 */
export function kimiOsVersion(input?: { system?: string; release?: string; version?: string }) {
  const system = input?.system ?? os.type()
  const release = input?.release ?? os.release()
  const version = input?.version ?? os.version?.()
  // Node's os.version() returns the Windows edition (for example,
  // "Windows 10 Pro"); Python's platform.version() returns the kernel version.
  if (system === "Windows_NT" && release) return release
  return version || `${system} ${release}`.trim()
}

export function kimiHeaders(): Record<string, string> {
  return {
    "User-Agent": USER_AGENT,
    "X-Msh-Platform": "kimi_cli",
    "X-Msh-Version": KIMI_CLI_VERSION,
    "X-Msh-Device-Name": asciiHeaderValue(os.hostname() || "unknown"),
    "X-Msh-Device-Model": asciiHeaderValue(kimiDeviceModel()),
    "X-Msh-Device-Id": getDeviceId(),
    "X-Msh-Os-Version": asciiHeaderValue(kimiOsVersion()),
  }
}
