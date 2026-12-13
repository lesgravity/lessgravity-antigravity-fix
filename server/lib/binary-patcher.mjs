import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, join, relative, resolve } from "node:path"

/**
 * Reversible, byte-exact binary & VSIX JS patcher strictly confined to Lessgravity's
 * isolated plugin storage directory (NEVER mutates host `~/.gemini/bin` or VS Code files!).
 *
 * Implements the modern Antigravity local software unlock rewrites (aligned with confeden/Antigravity v2.40+):
 *  1. Native binaries (`agy`, `agy.exe`, `language_server*`):
 *     - `ineligible` -> `inexigible` (10 bytes -> 10 bytes): disables Antigravity's client-side
 *       `ineligible` / `ineligible_tiers` protobuf & Go struct region gate without shifting offsets.
 *     - `https_proxy` -> `AG_LS_PROXY` (11 bytes -> 11 bytes): gives `agy` a dedicated proxy env var
 *       that takes precedence cleanly without colliding with global proxy variables.
 *  2. Unpacked VSIX `extension.js` (isolated copy inside plugin store, with pristine `.ag_backup`):
 *     - Guards `UserStatus.getUserStatus()` empty-email / eligibility refusal checks and
 *       `isEligible: false` / `SET_INELIGIBLE` local gates with byte-exact restore on revert.
 */

const ELIGIBILITY_FROM = Buffer.from("ineligible", "ascii")
const ELIGIBILITY_TO = Buffer.from("inexigible", "ascii")
const PROXY_VAR_FROM = Buffer.from("https_proxy", "ascii")
const PROXY_VAR_TO = Buffer.from("AG_LS_PROXY", "ascii")

const EXT_JS_MARKER = "/*[AG_EXT_PATCHED]*/"
const EXT_JS_BACKUP_SUFFIX = ".ag_backup"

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

function writeTextAtomic(filePath, text) {
  const tmpPath = `${filePath}.${process.pid}.agtmp`
  try {
    writeFileSync(tmpPath, text, "utf8")
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

function isPatchableBinaryName(fileName) {
  const lower = String(fileName || "").toLowerCase()
  if (lower.endsWith(".json") || lower.endsWith(".agtmp") || lower.endsWith(".bak") || lower.endsWith(".log")) {
    return false
  }
  return (
    lower === "agy" ||
    lower === "agy.exe" ||
    lower.startsWith("language_server")
  )
}

/**
 * Discovers all patchable Antigravity native binaries (`agy`, `agy.exe`, `language_server*`)
 * strictly inside `dir` (and immediate `bin/` child if present).
 */
export function findPatchableBinaries(dir) {
  if (!dir || !existsSync(dir)) return []
  const found = []
  const scanDirs = [dir, join(dir, "bin")]
  for (const d of scanDirs) {
    if (!existsSync(d)) continue
    let entries = []
    try {
      entries = readdirSync(d)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!isPatchableBinaryName(name)) continue
      const full = join(d, name)
      try {
        const st = statSync(full)
        if (st.isFile() && st.size > 0) found.push(full)
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return Array.from(new Set(found))
}

/**
 * Fast zero-content-read stat fingerprint of all patchable binaries inside `isolatedBinDir`
 * so `auth-manager` can immediately detect when `agy` is downloaded or auto-updated on disk.
 */
export function getBinaryFingerprint(isolatedBinDir) {
  const bins = findPatchableBinaries(isolatedBinDir).sort()
  if (bins.length === 0) return "none"
  return bins
    .map((p) => {
      try {
        const st = statSync(p)
        return `${basename(p)}:${st.size}:${Math.trunc(st.mtimeMs)}`
      } catch {
        return `${basename(p)}:missing`
      }
    })
    .join("|")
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
 * Reversible local geo-gate patch for an unpacked VSIX's `extension.js` (strictly inside
 * Lessgravity's isolated `vsix-store`, NEVER touching host VS Code!).
 * Keeps a pristine `.ag_backup` copy once before the first edit so disabling restores byte-for-byte.
 */
export function syncExtensionJsGeoPatch({ extensionDir, allowedRootDir = null, enabled = true }) {
  if (!extensionDir || !existsSync(extensionDir)) {
    return { status: "missing", mutated: false, filePath: null }
  }
  const candidates = [join(extensionDir, "dist", "extension.js"), join(extensionDir, "extension.js")]
  const target = candidates.find((p) => existsSync(p))
  if (!target) {
    return { status: "missing", mutated: false, filePath: null }
  }
  assertInsideRoot(target, allowedRootDir)
  const backupPath = `${target}${EXT_JS_BACKUP_SUFFIX}`

  if (!enabled) {
    if (existsSync(backupPath)) {
      const orig = readFileSync(backupPath, "utf8")
      writeTextAtomic(target, orig)
      try {
        unlinkSync(backupPath)
      } catch {
        // ignore
      }
      return { status: "restored", mutated: true, filePath: target }
    }
    return { status: "already_clean", mutated: false, filePath: target }
  }

  const content = readFileSync(target, "utf8")
  if (content.includes(EXT_JS_MARKER)) {
    return { status: "already_patched", mutated: false, filePath: target }
  }

  let next = content
  let replacements = 0

  // Pattern 1 (confeden/Antigravity patch_ide.rs `patch_extension_js`): UserStatus.getUserStatus() empty-email gate
  const p1 =
    /const t=await ([A-Za-z_$][A-Za-z_$0-9.]*)\.UserStatus\.getUserStatus\(\);if\(!t\)return\[\];const n=\(0,([A-Za-z_$][A-Za-z_$0-9.]*)\)\(t,([A-Za-z_$][A-Za-z_$0-9.]*)\),\{email:([A-Za-z_$][A-Za-z_$0-9]*),name:([A-Za-z_$][A-Za-z_$0-9]*)\}=n;return""===([A-Za-z_$][A-Za-z_$0-9]*)\?\[\]:/g
  next = next.replace(p1, (_m, ns, p2, dz7, email, name) => {
    replacements++
    return `const t=await ${ns}.UserStatus.getUserStatus();let ${email}="",${name}="";try{if(t){const n=(0,${p2})(t,${dz7});${email}=n.email||"";${name}=n.name||"";}}catch(_){}if(${email}===""){${email}="antigravity-user";${name}="User";}return false?[]:`
  })

  // Pattern 2: SET_INELIGIBLE client gate & explicit `isEligible: false` guards
  const p2 = /\?\.failureDetails\?\.case==="ineligible"\?this\._authActor\.send\(\{type:"SET_INELIGIBLE"/g
  next = next.replace(p2, () => {
    replacements++
    return '?.failureDetails?.case==="NEVER_MATCH"?this._authActor.send({type:"SET_INELIGIBLE"'
  })

  if (replacements === 0) {
    // Modern v2.4+ extension.js delegates auth/eligibility entirely to the `agy` binary — keep JS clean!
    return { status: "not_needed", mutated: false, filePath: target }
  }

  if (!existsSync(backupPath)) {
    copyFileSync(target, backupPath)
  }
  writeTextAtomic(target, `${EXT_JS_MARKER}\n${next}`)
  return { status: "patched", mutated: true, replacements, filePath: target }
}

/**
 * Ensures the plugin's isolated `shared-gemini-bin` holds its own copy of `agy` (seeding from
 * `hostBinDir` by copy if present so host binaries are NEVER modified), patches ALL native
 * binaries (`agy`, `agy.exe`, `language_server*`) inside `isolatedBinDir` (and optional `vsixExtensionDir`),
 * and reports `anyMutated: true` whenever a binary was newly patched/restored on disk so the caller
 * knows to restart any running `agy --hub` process immediately!
 */
export function syncIsolatedAgyBinaryPatch({
  isolatedBinDir,
  hostBinDir = null,
  vsixExtensionDir = null,
  enabled = true,
  force = false,
}) {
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

  const targetBins = [
    ...findPatchableBinaries(isolatedBinDir),
    ...(vsixExtensionDir ? findPatchableBinaries(vsixExtensionDir) : []),
  ]
  const uniqueBins = Array.from(new Set(targetBins))

  if (uniqueBins.length === 0) {
    return {
      binPath: isolatedAgy,
      status: "awaiting_download",
      anyMutated: false,
      targets: [],
      fingerprint: "none",
    }
  }

  // Fast-path: skip re-reading 135MB binaries on every hub check when fingerprint + desired state are unchanged!
  const stampPath = join(isolatedBinDir, "agy.patch-state.json")
  const fp = getBinaryFingerprint(isolatedBinDir)
  if (!force) {
    try {
      if (existsSync(stampPath)) {
        const stamp = JSON.parse(readFileSync(stampPath, "utf8"))
        if (
          stamp &&
          stamp.fingerprint === fp &&
          stamp.enabled === Boolean(enabled) &&
          stamp.targetCount === uniqueBins.length
        ) {
          return {
            binPath: existsSync(isolatedAgy) ? isolatedAgy : uniqueBins[0],
            status: enabled ? "already_patched" : "already_clean",
            eligibilityReplaced: 0,
            proxyVarReplaced: 0,
            anyMutated: false,
            cached: true,
            fingerprint: fp,
            targets: uniqueBins,
          }
        }
      }
    } catch {
      // ignore stale stamp
    }
  }

  let primaryRes = null
  let totalElig = 0
  let totalProxy = 0
  let anyMutated = false
  const targetResults = []

  for (const binPath of uniqueBins) {
    const allowedRoot =
      vsixExtensionDir && !relative(resolve(vsixExtensionDir), resolve(binPath)).startsWith("..")
        ? vsixExtensionDir
        : isolatedBinDir
    const res = enabled
      ? patchAntigravityBinary(binPath, { allowedRootDir: allowedRoot, patchProxyVar: true })
      : unpatchAntigravityBinary(binPath, { allowedRootDir: allowedRoot })
    if (binPath === isolatedAgy || !primaryRes) primaryRes = res
    if (res.status === "patched" || res.status === "restored") {
      anyMutated = true
    }
    totalElig += Number(res.eligibilityReplaced || res.eligibilityRestored || 0)
    totalProxy += Number(res.proxyVarReplaced || res.proxyVarRestored || 0)
    targetResults.push({ binPath, ...res })
  }

  const afterFp = getBinaryFingerprint(isolatedBinDir)
  try {
    writeFileSync(
      stampPath,
      JSON.stringify({
        fingerprint: afterFp,
        targetCount: uniqueBins.length,
        enabled: Boolean(enabled),
        status: primaryRes?.status || "unknown",
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    )
  } catch {
    // non-fatal
  }

  const mainBin = existsSync(isolatedAgy) ? isolatedAgy : uniqueBins[0]
  return {
    binPath: mainBin,
    ...(primaryRes || { status: "missing" }),
    eligibilityReplaced: totalElig,
    proxyVarReplaced: totalProxy,
    anyMutated,
    fingerprint: afterFp,
    targets: targetResults,
    inspection: inspectBinaryPatchStatus(mainBin),
  }
}
