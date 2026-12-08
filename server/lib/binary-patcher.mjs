import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

/**
 * Reversible, byte-exact same-length binary patcher for the isolated `agy` / `language_server`
 * binary inside Lessgravity plugin storage (never touches the host OS's `~/.gemini/bin`!).
 *
 * Implements the two local software unlock rewrites:
 *  1. `ineligible` -> `inexigible` (10 bytes -> 10 bytes): disables Antigravity's client-side
 *     `ineligible` / `ineligible_tiers` protobuf/JSON region gate without shifting offsets.
 *  2. `https_proxy` -> `AG_LS_PROXY` (11 bytes -> 11 bytes): lets Lessgravity route the language
 *     server via dedicated `AG_LS_PROXY` cleanly without colliding with global proxy variables.
 */

const ELIGIBILITY_FROM = Buffer.from("ineligible", "ascii")
const ELIGIBILITY_TO = Buffer.from("inexigible", "ascii")
const PROXY_VAR_FROM = Buffer.from("https_proxy", "ascii")
const PROXY_VAR_TO = Buffer.from("AG_LS_PROXY", "ascii")

export const DEFAULT_CLOUD_CODE_URL = "https://daily-cloudcode-pa.googleapis.com"

function replaceAllBytes(buf, from, to) {
  if (from.length !== to.length) {
    throw new Error("Same-length binary patch invariant violated")
  }
  let count = 0
  let pos = 0
  while (pos <= buf.length - from.length) {
    const idx = buf.indexOf(from, pos)
    if (idx === -1) break
    to.copy(buf, idx)
    count++
    pos = idx + from.length
  }
  return count
}

function countBytes(buf, needle) {
  let count = 0
  let pos = 0
  while (pos <= buf.length - needle.length) {
    const idx = buf.indexOf(needle, pos)
    if (idx === -1) break
    count++
    pos = idx + needle.length
  }
  return count
}

function isMachOBinary(buf) {
  if (buf.length < 4) return false
  const magic = buf.readUInt32BE(0)
  return (
    magic === 0xfeedface ||
    magic === 0xcefaedfe ||
    magic === 0xfeedfacf ||
    magic === 0xcffaedfe ||
    magic === 0xcafebabe ||
    magic === 0xbebafeca
  )
}

function assertInsideRoot(targetPath, allowedRootDir) {
  if (!allowedRootDir) return
  const rel = relative(resolve(allowedRootDir), resolve(targetPath))
  if (rel.startsWith("..") || rel.startsWith("/") || rel === "") {
    throw new Error(`Refusing to patch binary outside isolated plugin directory: ${targetPath}`)
  }
}

function writeBinaryAtomic(binPath, data, origMode) {
  const tmpPath = `${binPath}.${process.pid}.agtmp`
  try {
    writeFileSync(tmpPath, data)
    try {
      chmodSync(tmpPath, origMode || 0o755)
    } catch {
      // non-fatal on platforms without POSIX mode bits
    }
    // macOS Apple Silicon requires a valid ad-hoc Mach-O signature after in-place binary edits
    if (process.platform === "darwin" && isMachOBinary(data)) {
      try {
        execFileSync("codesign", ["--force", "--sign", "-", tmpPath], { stdio: "ignore", timeout: 15_000 })
      } catch {
        // non-fatal if codesign unavailable
      }
      try {
        execFileSync("xattr", ["-dr", "com.apple.quarantine", tmpPath], { stdio: "ignore", timeout: 5_000 })
      } catch {
        // ignore if quarantine attribute absent
      }
    }
    renameSync(tmpPath, binPath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

export function inspectBinaryPatchStatus(binPath) {
  if (!binPath || !existsSync(binPath)) {
    return {
      exists: false,
      eligibilityPatched: false,
      proxyVarPatched: false,
      eligibilityMatches: 0,
      proxyVarMatches: 0,
    }
  }
  const buf = readFileSync(binPath)
  const origElig = countBytes(buf, ELIGIBILITY_FROM)
  const patchedElig = countBytes(buf, ELIGIBILITY_TO)
  const origProxy = countBytes(buf, PROXY_VAR_FROM)
  const patchedProxy = countBytes(buf, PROXY_VAR_TO)
  return {
    exists: true,
    sizeBytes: buf.length,
    eligibilityPatched: patchedElig > 0 && origElig === 0,
    proxyVarPatched: patchedProxy > 0 && origProxy === 0,
    eligibilityMatches: patchedElig || origElig,
    proxyVarMatches: patchedProxy || origProxy,
  }
}

export function patchAntigravityBinary(binPath, options = {}) {
  const { allowedRootDir = null, patchProxyVar = true } = options
  if (!binPath || !existsSync(binPath)) {
    return { status: "missing", eligibilityReplaced: 0, proxyVarReplaced: 0 }
  }
  assertInsideRoot(binPath, allowedRootDir)

  const st = statSync(binPath)
  if (!st.isFile() || st.size === 0) {
    return { status: "missing", eligibilityReplaced: 0, proxyVarReplaced: 0 }
  }

  const data = Buffer.from(readFileSync(binPath))
  const origSize = data.length
  const eligibilityReplaced = replaceAllBytes(data, ELIGIBILITY_FROM, ELIGIBILITY_TO)
  const proxyVarReplaced = patchProxyVar ? replaceAllBytes(data, PROXY_VAR_FROM, PROXY_VAR_TO) : 0

  if (eligibilityReplaced === 0 && proxyVarReplaced === 0) {
    const alreadyPatched = countBytes(data, ELIGIBILITY_TO) > 0
    return {
      status: alreadyPatched ? "already_patched" : "signature_missing",
      eligibilityReplaced: 0,
      proxyVarReplaced: 0,
    }
  }

  if (data.length !== origSize) {
    throw new Error("Binary size changed unexpectedly during same-length patch")
  }
  writeBinaryAtomic(binPath, data, st.mode)
  return {
    status: "patched",
    eligibilityReplaced,
    proxyVarReplaced,
  }
}

export function unpatchAntigravityBinary(binPath, options = {}) {
  const { allowedRootDir = null } = options
  if (!binPath || !existsSync(binPath)) {
    return { status: "missing", eligibilityRestored: 0, proxyVarRestored: 0 }
  }
  assertInsideRoot(binPath, allowedRootDir)

  const st = statSync(binPath)
  const data = Buffer.from(readFileSync(binPath))
  const eligibilityRestored = replaceAllBytes(data, ELIGIBILITY_TO, ELIGIBILITY_FROM)
  const proxyVarRestored = replaceAllBytes(data, PROXY_VAR_TO, PROXY_VAR_FROM)

  if (eligibilityRestored === 0 && proxyVarRestored === 0) {
    return { status: "already_clean", eligibilityRestored: 0, proxyVarRestored: 0 }
  }
  writeBinaryAtomic(binPath, data, st.mode)
  return {
    status: "restored",
    eligibilityRestored,
    proxyVarRestored,
  }
}

/**
 * Ensures the plugin's isolated `shared-gemini-bin` holds its own copy of `agy` (seeding from
 * `hostBinDir` by copy if present so host binaries are NEVER modified) and applies or reverts
 * the local geo-gate patch according to `enabled`.
 */
export function syncIsolatedAgyBinaryPatch({ isolatedBinDir, hostBinDir = null, enabled = true }) {
  mkdirSync(isolatedBinDir, { recursive: true })
  const exeName = process.platform === "win32" ? "agy.exe" : "agy"
  const isolatedAgy = join(isolatedBinDir, exeName)

  if (!existsSync(isolatedAgy) && hostBinDir) {
    const hostAgy = join(hostBinDir, exeName)
    if (existsSync(hostAgy)) {
      copyFileSync(hostAgy, isolatedAgy)
      try {
        chmodSync(isolatedAgy, statSync(hostAgy).mode || 0o755)
      } catch {
        // ignore
      }
      const hostVer = join(hostBinDir, "agy.version.json")
      const isoVer = join(isolatedBinDir, "agy.version.json")
      if (existsSync(hostVer) && !existsSync(isoVer)) {
        try {
          copyFileSync(hostVer, isoVer)
        } catch {
          // ignore
        }
      }
    }
  }

  if (!existsSync(isolatedAgy)) {
    return { binPath: isolatedAgy, status: "awaiting_download" }
  }

  // Fast-path: skip re-reading a 135MB binary on every hub boot when size + mtimeMs + desired state are unchanged!
  const stampPath = join(isolatedBinDir, "agy.patch-state.json")
  const st = statSync(isolatedAgy)
  try {
    if (existsSync(stampPath)) {
      const stamp = JSON.parse(readFileSync(stampPath, "utf8"))
      if (stamp && stamp.size === st.size && stamp.mtimeMs === st.mtimeMs && stamp.enabled === Boolean(enabled)) {
        return {
          binPath: isolatedAgy,
          status: enabled ? "already_patched" : "already_clean",
          eligibilityReplaced: 0,
          proxyVarReplaced: 0,
          cached: true,
        }
      }
    }
  } catch {
    // ignore stale stamp
  }

  const res = enabled
    ? patchAntigravityBinary(isolatedAgy, { allowedRootDir: isolatedBinDir, patchProxyVar: true })
    : unpatchAntigravityBinary(isolatedAgy, { allowedRootDir: isolatedBinDir })

  try {
    const afterSt = statSync(isolatedAgy)
    writeFileSync(
      stampPath,
      JSON.stringify({
        size: afterSt.size,
        mtimeMs: afterSt.mtimeMs,
        enabled: Boolean(enabled),
        status: res.status,
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    )
  } catch {
    // non-fatal
  }

  return {
    binPath: isolatedAgy,
    ...res,
    inspection: inspectBinaryPatchStatus(isolatedAgy),
  }
}
