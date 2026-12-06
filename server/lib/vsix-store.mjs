import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, normalize, resolve } from "node:path"
import { inflateRawSync } from "node:zlib"

export const DEFAULT_EXTENSION_ID = "google.google-antigravity"
export const MARKETPLACE_QUERY_URL =
  "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery"
const MARKETPLACE_API_ACCEPT = "application/json;api-version=7.1-preview.1"
// Flags: IncludeVersions (0x1) | IncludeFiles (0x2) | IncludeVersionProperties (0x10) | IncludeAssetUri (0x80) = 147;
// 103 (official VS Code query mask) also returns all version VSIXPackage URLs cleanly.
const MARKETPLACE_FLAGS = 103
const MAX_VSIX_BYTES = 128 * 1024 * 1024

export function compareSemver(a, b) {
  const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0)
  const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da !== db) return da - db
  }
  return 0
}

/**
 * Queries VS Code Marketplace for all published versions of `extensionId`,
 * sorted newest-first, with direct VSIXPackage URLs.
 */
export async function fetchMarketplaceVersions(options = {}) {
  const extensionId = options.extensionId || DEFAULT_EXTENSION_ID
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 15_000

  const res = await fetchImpl(MARKETPLACE_QUERY_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: MARKETPLACE_API_ACCEPT,
      "User-Agent": "VSCode/1.99.0",
    },
    body: JSON.stringify({
      filters: [{ criteria: [{ filterType: 7, value: extensionId }] }],
      flags: MARKETPLACE_FLAGS,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!res.ok) {
    throw new Error(`Marketplace query failed: HTTP ${res.status}`)
  }

  const data = await res.json()
  const ext = data?.results?.[0]?.extensions?.[0]
  if (!ext || !Array.isArray(ext.versions)) {
    throw new Error(`Extension '${extensionId}' not found on Marketplace`)
  }

  const byVersion = new Map()
  for (const v of ext.versions) {
    if (!v?.version) continue
    // Prefer universal package (google.google-antigravity is universal JS)
    if (v.targetPlatform && v.targetPlatform !== "universal" && byVersion.has(v.version)) {
      continue
    }
    const vsixFile = (v.files || []).find(
      (f) => f?.assetType === "Microsoft.VisualStudio.Services.VSIXPackage" && f?.source
    )
    if (!vsixFile?.source) continue
    byVersion.set(v.version, {
      version: String(v.version),
      vsixUrl: String(vsixFile.source),
      lastUpdated: v.lastUpdated ? String(v.lastUpdated) : null,
      targetPlatform: v.targetPlatform || "universal",
    })
  }

  return Array.from(byVersion.values()).sort((a, b) => compareSemver(b.version, a.version))
}

/**
 * Pure-Node ZIP/VSIX extractor using built-in `node:zlib` (zero external `unzip` dependency,
 * works identically on macOS, Linux, Docker, and Windows) with strict Zip-Slip protection.
 */
export function extractZipBuffer(zipBuf, destDir) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error("Invalid VSIX/ZIP archive: buffer too small")
  }

  // Locate End of Central Directory record (signature 0x06054b50)
  const minOff = Math.max(0, zipBuf.length - 65557)
  let eocdOffset = -1
  for (let i = zipBuf.length - 22; i >= minOff; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid VSIX/ZIP archive: EOCD signature not found")
  }

  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10)
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
  const absDest = resolve(destDir)
  mkdirSync(absDest, { recursive: true })

  let ptr = cdOffset
  let extractedCount = 0

  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > zipBuf.length || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error("Invalid VSIX/ZIP archive: corrupt central directory header")
    }
    const method = zipBuf.readUInt16LE(ptr + 10)
    const compSize = zipBuf.readUInt32LE(ptr + 20)
    const nameLen = zipBuf.readUInt16LE(ptr + 28)
    const extraLen = zipBuf.readUInt16LE(ptr + 30)
    const commentLen = zipBuf.readUInt16LE(ptr + 32)
    const localHeaderOff = zipBuf.readUInt32LE(ptr + 42)
    const rawName = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8")
    ptr += 46 + nameLen + extraLen + commentLen

    // Zip-Slip guard: strictly reject absolute paths, null bytes, and any `..` traversal segment
    if (
      !rawName ||
      rawName.includes("\0") ||
      rawName.startsWith("/") ||
      rawName.startsWith("\\") ||
      /^[a-zA-Z]:/.test(rawName)
    ) {
      throw new Error(`Unsafe VSIX path rejected: ${rawName}`)
    }
    const normSegments = rawName.replace(/\\/g, "/").split("/")
    if (normSegments.some((seg) => seg === "..")) {
      throw new Error(`Unsafe VSIX traversal rejected: ${rawName}`)
    }
    const cleanRel = normalize(rawName)
    const outPath = resolve(absDest, cleanRel)
    if (outPath !== absDest && !outPath.startsWith(absDest + "/") && !outPath.startsWith(absDest + "\\")) {
      throw new Error(`Unsafe VSIX traversal rejected: ${rawName}`)
    }

    if (rawName.endsWith("/")) {
      mkdirSync(outPath, { recursive: true })
      continue
    }

    if (localHeaderOff + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOff) !== 0x04034b50) {
      throw new Error(`Invalid local file header for entry: ${rawName}`)
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOff + 26)
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOff + 28)
    const dataStart = localHeaderOff + 30 + localNameLen + localExtraLen
    const compData = zipBuf.subarray(dataStart, dataStart + compSize)

    let content
    if (method === 0) {
      content = compData
    } else if (method === 8) {
      content = inflateRawSync(compData)
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`)
    }

    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, content)
    extractedCount++
  }

  return extractedCount
}

/**
 * Resolves the unmodified extension root inside an unpacked VSIX directory.
 * Standard VSIX places files inside `extension/`; local VS Code extension copies place them at root.
 */
export function resolveExtensionRoot(unpackedDir) {
  const nested = join(unpackedDir, "extension")
  if (existsSync(join(nested, "package.json"))) return nested
  if (existsSync(join(unpackedDir, "package.json"))) return unpackedDir
  return null
}

/**
 * Manages on-disk VSIX cache, version state (`workingVersions`, `failedVersions`, `activeVersion`),
 * and offline rollback snapshots without ever mutating original extension files.
 */
export class VsixStore {
  constructor(storeDir) {
    this.storeDir = resolve(storeDir)
    this.versionsDir = join(this.storeDir, "versions")
    this.statePath = join(this.storeDir, "state.json")
    mkdirSync(this.versionsDir, { recursive: true })
  }

  readState() {
    const empty = {
      activeVersion: null,
      workingVersions: [],
      failedVersions: {},
      lastCheckAt: null,
    }
    if (!existsSync(this.statePath)) return empty
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8"))
      return {
        activeVersion: typeof parsed?.activeVersion === "string" ? parsed.activeVersion : null,
        workingVersions: Array.isArray(parsed?.workingVersions)
          ? parsed.workingVersions.filter((v) => typeof v === "string")
          : [],
        failedVersions:
          parsed?.failedVersions && typeof parsed.failedVersions === "object"
            ? parsed.failedVersions
            : {},
        lastCheckAt: typeof parsed?.lastCheckAt === "string" ? parsed.lastCheckAt : null,
      }
    } catch {
      return empty
    }
  }

  writeState(next) {
    mkdirSync(this.storeDir, { recursive: true })
    writeFileSync(this.statePath, JSON.stringify(next, null, 2), "utf8")
    return next
  }

  getVersionDir(version) {
    const safe = String(version).replace(/[^a-zA-Z0-9._-]/g, "_")
    return join(this.versionsDir, safe)
  }

  getInstalledExtensionDir(version) {
    const unpackedDir = join(this.getVersionDir(version), "unpacked")
    if (!existsSync(unpackedDir)) return null
    return resolveExtensionRoot(unpackedDir)
  }

  listCachedVersions() {
    if (!existsSync(this.versionsDir)) return []
    return readdirSync(this.versionsDir)
      .filter((ver) => Boolean(this.getInstalledExtensionDir(ver)))
      .sort((a, b) => compareSemver(b, a))
  }

  /**
   * Returns locally cached working versions (newest/most-recent-working first)
   * that are ready for instant offline rollback.
   */
  getOfflineWorkingVersions() {
    const state = this.readState()
    return state.workingVersions.filter((ver) => Boolean(this.getInstalledExtensionDir(ver)))
  }

  markWorking(version, maxCachedWorking = 5) {
    const state = this.readState()
    const nextWorking = [version, ...state.workingVersions.filter((v) => v !== version)]
    delete state.failedVersions[version]
    state.activeVersion = version
    state.workingVersions = nextWorking
    this.writeState(state)
    this.pruneOldVersions(maxCachedWorking)
    return state
  }

  markFailed(version, reason, appSignature = "") {
    const state = this.readState()
    state.failedVersions[version] = {
      reason: String(reason || "Unknown compatibility error"),
      appSignature,
      at: new Date().toISOString(),
    }
    state.workingVersions = state.workingVersions.filter((v) => v !== version)
    if (state.activeVersion === version) {
      state.activeVersion = null
    }
    this.writeState(state)
    return state
  }

  setLastCheckAt(iso = new Date().toISOString()) {
    const state = this.readState()
    state.lastCheckAt = iso
    this.writeState(state)
  }

  /**
   * Downloads and extracts an unmodified VSIX package for `version` into `versions/<version>/unpacked/`.
   * If already extracted and intact, reuses the local copy directly.
   */
  async ensureDownloaded(descriptor, options = {}) {
    const existing = this.getInstalledExtensionDir(descriptor.version)
    if (existing && !options.force) {
      return { version: descriptor.version, extensionDir: existing, fromCache: true }
    }

    const fetchImpl = options.fetchImpl || globalThis.fetch
    const timeoutMs = options.timeoutMs ?? 90_000
    const res = await fetchImpl(descriptor.vsixUrl, {
      headers: { "User-Agent": "VSCode/1.99.0" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      throw new Error(`Failed to download VSIX ${descriptor.version}: HTTP ${res.status}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > MAX_VSIX_BYTES) {
      throw new Error(`VSIX ${descriptor.version} exceeds safety size limit (${MAX_VSIX_BYTES} bytes)`)
    }

    const verDir = this.getVersionDir(descriptor.version)
    const tmpUnpacked = join(verDir, `unpacked.tmp.${Date.now()}`)
    const finalUnpacked = join(verDir, "unpacked")
    mkdirSync(verDir, { recursive: true })

    try {
      const sha256 = createHash("sha256").update(buf).digest("hex")
      writeFileSync(join(verDir, "package.vsix"), buf)
      extractZipBuffer(buf, tmpUnpacked)
      const root = resolveExtensionRoot(tmpUnpacked)
      if (!root) {
        throw new Error(`Extracted VSIX ${descriptor.version} does not contain package.json`)
      }
      rmSync(finalUnpacked, { recursive: true, force: true })
      cpSync(tmpUnpacked, finalUnpacked, { recursive: true })
      writeFileSync(
        join(verDir, "meta.json"),
        JSON.stringify(
          {
            version: descriptor.version,
            vsixUrl: descriptor.vsixUrl,
            sha256,
            sizeBytes: buf.byteLength,
            downloadedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        "utf8"
      )
      return {
        version: descriptor.version,
        extensionDir: resolveExtensionRoot(finalUnpacked),
        fromCache: false,
      }
    } finally {
      rmSync(tmpUnpacked, { recursive: true, force: true })
    }
  }

  /**
   * Optional offline seed: copies an existing unmodified unpacked extension directory
   * (e.g. from local VS Code extensions dir) into the store under its package.json version.
   */
  seedFromUnpackedDir(sourceDir) {
    const pkgPath = join(sourceDir, "package.json")
    if (!existsSync(pkgPath)) return null
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
    const version = String(pkg.version || "").trim()
    if (!version) return null
    const existing = this.getInstalledExtensionDir(version)
    if (existing) return { version, extensionDir: existing, fromCache: true }

    const verDir = this.getVersionDir(version)
    const finalUnpacked = join(verDir, "unpacked", "extension")
    mkdirSync(finalUnpacked, { recursive: true })
    cpSync(sourceDir, finalUnpacked, { recursive: true })
    return { version, extensionDir: finalUnpacked, fromCache: false }
  }

  pruneOldVersions(maxCachedWorking = 5) {
    const state = this.readState()
    const keep = new Set([
      ...(state.activeVersion ? [state.activeVersion] : []),
      ...state.workingVersions.slice(0, Math.max(1, maxCachedWorking)),
    ])
    for (const ver of this.listCachedVersions()) {
      if (!keep.has(ver)) {
        rmSync(this.getVersionDir(ver), { recursive: true, force: true })
      }
    }
  }
}
