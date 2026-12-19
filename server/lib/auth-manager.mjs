import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import {
  DEFAULT_CLOUD_CODE_URL,
  getBinaryFingerprint,
  inspectBinaryPatchStatus,
  syncExtensionJsGeoPatch,
  syncIsolatedAgyBinaryPatch,
} from "./binary-patcher.mjs"
import { forwardToOriginalHub } from "./boundary.mjs"
import { SmartDnsConnectProxy } from "./smart-dns-proxy.mjs"
import { AntigravityVersionManager } from "./version-manager.mjs"

const RPC_GET_AUTH_STATUS = "/exa.language_server_pb.LanguageServerService/GetAuthStatus"
const RPC_GET_USER_STATUS = "/exa.language_server_pb.LanguageServerService/GetUserStatus"
const RPC_GET_LOAD_CODE_ASSIST = "/exa.language_server_pb.LanguageServerService/GetLoadCodeAssist"
const RPC_GET_AVAILABLE_MODELS = "/exa.language_server_pb.LanguageServerService/GetAvailableModels"
const RPC_RETRIEVE_QUOTA_SUMMARY = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary"
const RPC_GET_CASCADE_MODEL_CONFIG = "/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData"
const RPC_LOGIN = "/exa.language_server_pb.LanguageServerService/Login"
const RPC_GET_LOGIN_SESSION = "/exa.language_server_pb.LanguageServerService/GetLoginSession"
const RPC_SWITCH_TO_AUTH_CODE = "/exa.language_server_pb.LanguageServerService/SwitchLoginToAuthCode"
const RPC_SUBMIT_AUTH_CODE = "/exa.language_server_pb.LanguageServerService/SubmitLoginAuthCode"
const RPC_CANCEL_LOGIN = "/exa.language_server_pb.LanguageServerService/CancelLogin"
const RPC_AUTH_LOGOUT = "/exa.language_server_pb.LanguageServerService/AuthLogout"

function normalizeProxyUrl(raw) {
  const s = String(raw || "").trim()
  if (!s) return ""
  try {
    const u = new URL(s)
    if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "socks5:" || u.protocol === "socks5h:") {
      return u.toString().replace(/\/+$/, "")
    }
  } catch {
    // ignore malformed proxy URL
  }
  return ""
}

function buildProxyEnv(proxyUrl, cloudCodeUrl = DEFAULT_CLOUD_CODE_URL, agLsProxyUrl = "") {
  const clean = normalizeProxyUrl(proxyUrl)
  const cleanAgLs = normalizeProxyUrl(agLsProxyUrl) || clean
  const cleanCloudCode = String(cloudCodeUrl || "").trim()
  const baseEnv = cleanCloudCode ? { CLOUD_CODE_URL: cleanCloudCode } : {}
  if (!clean && !cleanAgLs) {
    // Explicitly unset proxy env vars so direct / VPN-free mode never inherits stale proxy vars
    // (especially `AG_LS_PROXY` which takes precedence inside patched `agy`!).
    return {
      ...baseEnv,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      AG_LS_PROXY: undefined,
      AGY_LLM_GATEWAY_PROXY_URL: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
    }
  }
  if (!clean && cleanAgLs) {
    return {
      ...baseEnv,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      AG_LS_PROXY: cleanAgLs,
      AGY_LLM_GATEWAY_PROXY_URL: cleanAgLs,
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    }
  }
  return {
    ...baseEnv,
    HTTP_PROXY: clean,
    HTTPS_PROXY: clean,
    ALL_PROXY: clean,
    AG_LS_PROXY: cleanAgLs,
    AGY_LLM_GATEWAY_PROXY_URL: cleanAgLs,
    http_proxy: clean,
    https_proxy: clean,
    all_proxy: clean,
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  }
}

function prepareIsolatedAccountHome(dataDir, poolKey, { patchLocalGeoGate = true, hostBinDir } = {}) {
  const accountHome = join(dataDir, "accounts", poolKey, "home")
  const geminiDir = join(accountHome, ".gemini")
  mkdirSync(geminiDir, { recursive: true })
  mkdirSync(join(accountHome, ".config"), { recursive: true })
  mkdirSync(join(accountHome, ".local", "share"), { recursive: true })

  // Always isolate the plugin's `shared-gemini-bin` inside `dataDir` (never mutate host `~/.gemini/bin`!)
  // so local geo-gate binary patches apply cleanly to plugin-managed hubs while keeping host IDE untouched.
  const hostBin = hostBinDir === undefined ? join(homedir(), ".gemini", "bin") : hostBinDir
  const isolatedBin = join(dataDir, "shared-gemini-bin")
  mkdirSync(isolatedBin, { recursive: true })
  syncIsolatedAgyBinaryPatch({
    isolatedBinDir: isolatedBin,
    hostBinDir: hostBin && existsSync(hostBin) ? hostBin : null,
    enabled: patchLocalGeoGate,
  })

  const binLink = join(geminiDir, "bin")
  let needsLink = true
  try {
    const st = lstatSync(binLink)
    if (st.isSymbolicLink()) {
      // Repoint legacy symlinks that pointed directly at host `~/.gemini/bin` onto our isolated dir
      const real = resolve(binLink)
      if (real === resolve(isolatedBin)) {
        needsLink = false
      } else {
        unlinkSync(binLink)
      }
    } else {
      needsLink = false
    }
  } catch {
    needsLink = true
  }
  if (needsLink) {
    try {
      symlinkSync(isolatedBin, binLink, "dir")
    } catch {
      // non-fatal if symlink unsupported
    }
  }

  return {
    HOME: accountHome,
    XDG_CONFIG_HOME: join(accountHome, ".config"),
    XDG_DATA_HOME: join(accountHome, ".local", "share"),
  }
}

function sanitizeAccountId(raw) {
  const clean = String(raw || "default")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .slice(0, 48)
  return clean || "default"
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * Manages Antigravity authentication and account switching strictly INSIDE the plugin
 * using the unmodified official `agy --hub` RPCs (zero auth tokens stored in Lessgravity!).
 *
 * Supports two config-selectable architectures:
 *  - Mode A (`"single_hub"`, default — matches real VS Code):
 *    ONE `agy --hub` process (`--app_data_dir=antigravity`); switching accounts performs
 *    official `AuthLogout` followed by `Login` (exact same flow as Sign Out -> Sign In in VS Code).
 *  - Mode B (`"per_account_hub"`):
 *    Dedicated isolated `agy --hub` process and `--app_data_dir=antigravity-<accountId>`
 *    per account, keeping local session state completely separate with instant switching.
 */
export class AntigravityAccountManager {
  constructor(options = {}) {
    if (!options.dataDir) {
      throw new Error("AntigravityAccountManager requires dataDir")
    }
    this.dataDir = resolve(options.dataDir)
    this.sharedVsixStoreDir = join(this.dataDir, "vsix-store")
    this.accountsStatePath = join(this.dataDir, "accounts-state.json")
    this.accountMode = options.accountMode === "single_hub" ? "single_hub" : "per_account_hub"
    this.patchLocalGeoGate = options.patchLocalGeoGate !== false
    this.enableSmartDnsProxy = options.enableSmartDnsProxy === true && this.patchLocalGeoGate
    this.smartDnsResolveOverride = typeof options.smartDnsResolveOverride === "function" ? options.smartDnsResolveOverride : null
    this.binaryWatchdogIntervalMs = Number(options.binaryWatchdogIntervalMs) || 60_000
    this.binaryWatchdogTimer = null
    this.smartDnsProxies = new Map() // accountKey -> SmartDnsConnectProxy
    this.cloudCodeUrl =
      typeof options.cloudCodeUrl === "string" && options.cloudCodeUrl.trim()
        ? options.cloudCodeUrl.trim()
        : DEFAULT_CLOUD_CODE_URL
    this.isolatedBinDir = join(this.dataDir, "shared-gemini-bin")
    this.hostBinDir =
      options.hostBinDir === null
        ? null
        : typeof options.hostBinDir === "string"
          ? options.hostBinDir
          : join(homedir(), ".gemini", "bin")
    this.lastGeoPatchResult = null
    this.lastExtJsPatchResult = null
    this.hubBinaryFingerprints = new Map() // accountKey -> binary fingerprint active when hub booted
    this.managerOptions = {
      extensionId: options.extensionId,
      appSignature: options.appSignature || "lessgravity",
      pinnedVersion: options.pinnedVersion || "",
      checkIntervalHours: options.checkIntervalHours || 6,
      maxCachedWorking: options.maxCachedWorking || 5,
      fetchImpl: options.fetchImpl,
      vscodeApi: options.vscodeApi,
      verifyHub: options.verifyHub,
      verifyCompatibility: options.verifyCompatibility,
      seedDir: options.seedDir,
      baseConfig: { ...(options.config || {}) },
      log: options.log || (() => {}),
      onNotify: options.onNotify || (() => {}),
    }

    mkdirSync(this.dataDir, { recursive: true })
    const persisted = this._readAccountsState()
    this.activeAccountId = sanitizeAccountId(options.defaultAccountId || persisted.activeAccountId || "default")
    this.knownAccounts = new Set(persisted.accounts.length > 0 ? persisted.accounts : [this.activeAccountId])
    this.managers = new Map() // accountKey -> AntigravityVersionManager
    this.managerProxyUrls = new Map() // accountKey -> string
    this.signedInCache = new Map() // accountKey -> { signedIn: boolean, checkedAt: number }
    this.pendingLoginPromises = new Map()
    this.pendingNewAccountKeys = new Set()
  }

  _readAccountsState() {
    if (!existsSync(this.accountsStatePath)) {
      return { activeAccountId: "default", accounts: ["default"] }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.accountsStatePath, "utf8"))
      return {
        activeAccountId: typeof parsed?.activeAccountId === "string" ? sanitizeAccountId(parsed.activeAccountId) : "default",
        accounts: Array.isArray(parsed?.accounts)
          ? parsed.accounts.map(sanitizeAccountId).filter(Boolean)
          : ["default"],
      }
    } catch {
      return { activeAccountId: "default", accounts: ["default"] }
    }
  }

  _writeAccountsState() {
    writeFileSync(
      this.accountsStatePath,
      JSON.stringify(
        {
          accountMode: this.accountMode,
          activeAccountId: this.activeAccountId,
          accounts: Array.from(this.knownAccounts),
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    )
  }

  _resolvePoolKey(requestedAccountId) {
    if (this.accountMode === "single_hub") {
      return "default"
    }
    return sanitizeAccountId(requestedAccountId || this.activeAccountId)
  }

  _getOrCreateManager(poolKey, proxyUrl = "", agLsProxyUrl = "") {
    const cleanProxy = normalizeProxyUrl(proxyUrl)
    const existing = this.managers.get(poolKey)
    if (existing) return existing

    const isIsolated = this.accountMode === "per_account_hub"
    const accountDataDir = isIsolated ? join(this.dataDir, "accounts", poolKey) : this.dataDir
    mkdirSync(accountDataDir, { recursive: true })

    // In Mode B (`per_account_hub`), isolate BOTH `--app_data_dir` AND `HOME` / XDG dirs per account
    // (empirically verified against `agy`: isolated HOME guarantees completely separate OAuth credentials
    // per Lessgravity account while sharing the unpacked VSIX store and `agy` binary).
    // When Lessgravity provides an account's sing-box proxy URL (`http://127.0.0.1:<port>`),
    // inject `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` + `NO_PROXY=127.0.0.1,localhost,::1` so `agy --hub`
    // routes all outbound Google traffic natively through that account's assigned proxy/country!
    // Always isolate `~/.gemini/bin` -> plugin `shared-gemini-bin` in BOTH `per_account_hub` and `single_hub`
    // modes so local geo-gate binary patches (`ineligible -> inexigible`, `https_proxy -> AG_LS_PROXY`)
    // apply reliably to every plugin-managed hub without EVER modifying host `~/.gemini/bin`!
    const homeEnv = prepareIsolatedAccountHome(this.dataDir, isIsolated ? poolKey : "default", {
      patchLocalGeoGate: this.patchLocalGeoGate,
      hostBinDir: this.hostBinDir,
    })
    const proxyEnv = buildProxyEnv(cleanProxy, this.cloudCodeUrl, agLsProxyUrl)
    const combinedEnv = { ...homeEnv, ...proxyEnv }
    const envOverrides = Object.keys(combinedEnv).length > 0 ? combinedEnv : null
    const existingArgs = Array.isArray(this.managerOptions.baseConfig["antigravity.serverArgs"])
      ? [...this.managerOptions.baseConfig["antigravity.serverArgs"]]
      : []
    const serverArgs = isIsolated && poolKey !== "default"
      ? [...existingArgs.filter((a) => !String(a).startsWith("--app_data_dir=")), `--app_data_dir=antigravity-${poolKey}`]
      : existingArgs

    const mgr = new AntigravityVersionManager({
      storeDir: this.sharedVsixStoreDir,
      runtimeStorageDir: join(accountDataDir, "runtime-state"),
      envOverrides,
      extensionId: this.managerOptions.extensionId,
      appSignature: this.managerOptions.appSignature,
      pinnedVersion: this.managerOptions.pinnedVersion,
      checkIntervalHours: this.managerOptions.checkIntervalHours,
      maxCachedWorking: this.managerOptions.maxCachedWorking,
      fetchImpl: this.managerOptions.fetchImpl,
      vscodeApi: this.managerOptions.vscodeApi,
      verifyHub: this.managerOptions.verifyHub,
      verifyCompatibility: this.managerOptions.verifyCompatibility,
      seedDir: this.managerOptions.seedDir,
      // Per-account hubs share the unpacked VSIX store with the default hub — boot straight from disk (~70ms)
      // instead of blocking every login on a live VS Code Marketplace query!
      preferOfflineOnStart: isIsolated && poolKey !== "default",
      config: {
        ...this.managerOptions.baseConfig,
        ...(cleanProxy ? { "http.proxy": cleanProxy, "http.proxySupport": "on" } : {}),
        ...(serverArgs.length > 0 ? { "antigravity.serverArgs": serverArgs } : {}),
      },
      log: (lvl, msg) => this.managerOptions.log(lvl, `[${poolKey}] ${msg}`),
      onNotify: this.managerOptions.onNotify,
    })

    this.managers.set(poolKey, mgr)
    this.managerProxyUrls.set(poolKey, cleanProxy)
    return mgr
  }

  getActiveManager(requestedAccountId, proxyUrl = "") {
    const key = this._resolvePoolKey(requestedAccountId)
    return this._getOrCreateManager(key, proxyUrl)
  }

  async _ensureSmartDnsProxy(poolKey, upstreamProxyUrl) {
    if (!this.enableSmartDnsProxy) return ""
    const cleanUpstream = normalizeProxyUrl(upstreamProxyUrl)
    const existing = this.smartDnsProxies.get(poolKey)
    if (existing && existing.upstreamProxyUrl === cleanUpstream && existing.proxyUrl) {
      return existing.proxyUrl
    }
    if (existing) {
      this.smartDnsProxies.delete(poolKey)
      await existing.close().catch(() => {})
    }
    const proxy = new SmartDnsConnectProxy({
      upstreamProxyUrl: cleanUpstream,
      resolveGateIp: this.smartDnsResolveOverride,
    })
    const url = await proxy.start()
    this.smartDnsProxies.set(poolKey, proxy)
    return url
  }

  invalidateSmartDnsCaches() {
    for (const proxy of this.smartDnsProxies.values()) {
      proxy.invalidateCache()
    }
  }

  _startBinaryWatchdog() {
    if (this.binaryWatchdogTimer || !this.patchLocalGeoGate || this.binaryWatchdogIntervalMs <= 0) return
    this.binaryWatchdogTimer = setInterval(() => {
      if (!this.patchLocalGeoGate) return
      const currentFp = getBinaryFingerprint(this.isolatedBinDir)
      if (currentFp === "none") return
      const needsSync = Array.from(this.hubBinaryFingerprints.values()).some((fp) => fp && fp !== currentFp)
      if (!needsSync && this.hubBinaryFingerprints.size > 0) return
      try {
        const res = syncIsolatedAgyBinaryPatch({
          isolatedBinDir: this.isolatedBinDir,
          enabled: this.patchLocalGeoGate,
        })
        this.lastGeoPatchResult = res
        if (res.anyMutated) {
          const nextFp = getBinaryFingerprint(this.isolatedBinDir)
          this.managerOptions.log("info", `[watchdog] Auto-patched newly updated agy binary on disk (${res.status}) — restarting active hubs`)
          for (const [k, mgr] of this.managers.entries()) {
            if (!mgr.getActive()) continue
            mgr
              .stop()
              .then(() => mgr.start())
              .then(() => {
                this.hubBinaryFingerprints.set(k, nextFp)
              })
              .catch(() => {})
          }
        }
      } catch {
        // non-fatal watchdog tick
      }
    }, this.binaryWatchdogIntervalMs)
    if (typeof this.binaryWatchdogTimer.unref === "function") {
      this.binaryWatchdogTimer.unref()
    }
  }

  _stopBinaryWatchdog() {
    if (this.binaryWatchdogTimer) {
      clearInterval(this.binaryWatchdogTimer)
      this.binaryWatchdogTimer = null
    }
  }

  async ensureActiveHub(requestedAccountId, options = {}) {
    const key = this._resolvePoolKey(requestedAccountId)
    const requestedProxy = normalizeProxyUrl(options?.proxyUrl)
    const prevProxy = this.managerProxyUrls.get(key) || ""
    // If Lessgravity assigned/changed the account's sing-box proxy URL, cleanly restart this hub with the new proxy env
    if (requestedProxy && this.managers.has(key) && prevProxy !== requestedProxy) {
      const oldMgr = this.managers.get(key)
      this.managers.delete(key)
      this.managerProxyUrls.delete(key)
      this.hubBinaryFingerprints.delete(key)
      await oldMgr?.stop?.().catch(() => {})
    }
    const effectiveUpstream = requestedProxy || prevProxy
    const agLsProxyUrl = await this._ensureSmartDnsProxy(key, effectiveUpstream).catch(() => "")
    const mgr = this._getOrCreateManager(key, effectiveUpstream, agLsProxyUrl)
    let active = mgr.getActive()

    // Watchdog: if `agy` on disk was silently updated by Google while the hub was already running,
    // re-patch it and restart the hub cleanly so the running process NEVER stays unpatched!
    if (active && this.patchLocalGeoGate) {
      const currentFp = getBinaryFingerprint(this.isolatedBinDir)
      const bootedFp = this.hubBinaryFingerprints.get(key)
      if (bootedFp && currentFp !== "none" && currentFp !== bootedFp) {
        try {
          const recheck = syncIsolatedAgyBinaryPatch({
            isolatedBinDir: this.isolatedBinDir,
            vsixExtensionDir: active.loaded?.extensionDir || null,
            enabled: this.patchLocalGeoGate,
          })
          this.lastGeoPatchResult = recheck
          if (recheck.anyMutated) {
            this.managerOptions.log("info", `[${key}] Re-patched updated agy binary — restarting hub so patch takes effect live`)
            await mgr.stop().catch(() => {})
            active = null
          } else {
            this.hubBinaryFingerprints.set(key, currentFp)
          }
        } catch {
          // non-fatal
        }
      }
    }

    if (!active) {
      // Pre-patch any already-unpacked VSIX extension.js before starting the hub
      try {
        const cachedWorking = mgr.store?.getOfflineWorkingVersions?.() || []
        const latestVer = cachedWorking[0] || mgr.store?.listCachedVersions?.()?.[0]
        const extDir = latestVer ? mgr.store.getInstalledExtensionDir(latestVer) : null
        if (extDir) {
          this.lastExtJsPatchResult = syncExtensionJsGeoPatch({
            extensionDir: extDir,
            allowedRootDir: this.sharedVsixStoreDir,
            enabled: this.patchLocalGeoGate,
          })
        }
      } catch {
        // non-fatal
      }

      active = await mgr.start()

      // CRITICAL: On fresh installs / VSIX updates, `mgr.start()` downloads `agy` AND spawns `agy --hub`
      // from the UNPATCHED binary! Immediately check & patch both the binary and extension.js, and if
      // anything was newly patched on disk, restart the hub ONCE right now so the LIVE process runs patched!
      try {
        const extDir = active?.loaded?.extensionDir || null
        const binRes = syncIsolatedAgyBinaryPatch({
          isolatedBinDir: this.isolatedBinDir,
          vsixExtensionDir: extDir,
          enabled: this.patchLocalGeoGate,
        })
        this.lastGeoPatchResult = binRes
        const jsRes = extDir
          ? syncExtensionJsGeoPatch({
              extensionDir: extDir,
              allowedRootDir: this.sharedVsixStoreDir,
              enabled: this.patchLocalGeoGate,
            })
          : { status: "missing", mutated: false }
        this.lastExtJsPatchResult = jsRes

        if (binRes.anyMutated || jsRes.mutated) {
          this.managerOptions.log(
            "info",
            `[${key}] Applied local geo-gate patch (bin=${binRes.status}, js=${jsRes.status}) — restarting agy --hub so running process uses patched binary`
          )
          await mgr.stop().catch(() => {})
          active = await mgr.start()
        }
        this.hubBinaryFingerprints.set(key, getBinaryFingerprint(this.isolatedBinDir))
      } catch {
        // non-fatal
      }
    }
    return { key, manager: mgr, active }
  }

  /**
   * Forces a live verification & re-application of the local geo-gate patch (`ineligible -> inexigible`,
   * `https_proxy -> AG_LS_PROXY`, plus VSIX `extension.js`), restarting the active hub(s) if the
   * running process booted before the patch was applied.
   */
  async reapplyGeoPatch(requestedAccountId) {
    const key = this._resolvePoolKey(requestedAccountId)
    const mgr = this.managers.get(key) || null
    const extDir = mgr?.getActive?.()?.loaded?.extensionDir || null

    const binRes = syncIsolatedAgyBinaryPatch({
      isolatedBinDir: this.isolatedBinDir,
      hostBinDir: this.hostBinDir && existsSync(this.hostBinDir) ? this.hostBinDir : null,
      vsixExtensionDir: extDir,
      enabled: this.patchLocalGeoGate,
      force: true,
    })
    this.lastGeoPatchResult = binRes

    const jsRes = extDir
      ? syncExtensionJsGeoPatch({
          extensionDir: extDir,
          allowedRootDir: this.sharedVsixStoreDir,
          enabled: this.patchLocalGeoGate,
        })
      : { status: "not_loaded", mutated: false }
    this.lastExtJsPatchResult = jsRes

    let restarted = false
    const currentFp = getBinaryFingerprint(this.isolatedBinDir)
    const bootedFp = this.hubBinaryFingerprints.get(key)
    const needsRestart = Boolean(
      mgr?.getActive?.() && (binRes.anyMutated || jsRes.mutated || (bootedFp && currentFp !== bootedFp))
    )
    if (needsRestart && mgr) {
      await mgr.stop().catch(() => {})
      await mgr.start()
      this.hubBinaryFingerprints.set(key, getBinaryFingerprint(this.isolatedBinDir))
      restarted = true
    }

    const status = this.getGeoPatchStatus()
    return {
      ok: true,
      patchedNow: Boolean(binRes.anyMutated || jsRes.mutated),
      restarted,
      binaryPatched: Boolean(status.inspection?.eligibilityPatched),
      extensionJsStatus: jsRes.status,
      ...status,
    }
  }

  getGeoPatchStatus() {
    const exeName = process.platform === "win32" ? "agy.exe" : "agy"
    const binPath = join(this.isolatedBinDir, exeName)
    const inspection = inspectBinaryPatchStatus(binPath)
    const currentFp = getBinaryFingerprint(this.isolatedBinDir)
    const activeBootedFps = Array.from(this.hubBinaryFingerprints.values())
    const runningHubPatched = Boolean(
      this.patchLocalGeoGate &&
        inspection.eligibilityPatched &&
        (activeBootedFps.length === 0 || activeBootedFps.every((fp) => fp === currentFp))
    )
    return {
      enabled: this.patchLocalGeoGate,
      cloudCodeUrl: this.cloudCodeUrl,
      binPath,
      runningHubPatched,
      lastResult: this.lastGeoPatchResult,
      lastExtJsResult: this.lastExtJsPatchResult,
      inspection,
    }
  }

  async start() {
    const { manager, active } = await this.ensureActiveHub(this.activeAccountId)
    manager.startAutoUpdateLoop()
    this._startBinaryWatchdog()
    this._writeAccountsState()
    return active
  }

  async stopAll() {
    this._stopBinaryWatchdog()
    for (const mgr of this.managers.values()) {
      await mgr.stop().catch(() => {})
    }
    for (const proxy of this.smartDnsProxies.values()) {
      await proxy.close().catch(() => {})
    }
    this.smartDnsProxies.clear()
    this.managers.clear()
    this.managerProxyUrls.clear()
    this.hubBinaryFingerprints.clear()
    this.signedInCache.clear()
    this.pendingLoginPromises.clear()
    this.pendingNewAccountKeys.clear()
  }

  _readRecentRefusalFromCliLog(poolKey) {
    const isIsolated = this.accountMode === "per_account_hub"
    const appDirName = isIsolated && poolKey !== "default" ? `antigravity-${poolKey}` : "antigravity"
    const baseHome = join(this.dataDir, "accounts", isIsolated ? poolKey : "default", "home")
    const logPath = join(baseHome, ".gemini", appDirName, "cli.log")
    if (!existsSync(logPath)) return null
    try {
      const st = statSync(logPath)
      if (Date.now() - st.mtimeMs > 120_000) return null
      const tailBytes = Math.min(st.size, 8192)
      if (tailBytes <= 0) return null
      const buf = Buffer.alloc(tailBytes)
      const fd = openSync(logPath, "r")
      try {
        readSync(fd, buf, 0, tailBytes, st.size - tailBytes)
      } finally {
        closeSync(fd)
      }
      const text = buf.toString("utf8")
      const matches = Array.from(text.matchAll(/refusal="([^"]+)"/g))
      if (matches.length === 0) return null
      const last = matches[matches.length - 1][1]
      return last ? last.replace(/\\"/g, '"').trim() : null
    } catch {
      return null
    }
  }

  async _disposeTemporaryHub(poolKey) {
    this.pendingLoginPromises.delete(poolKey)
    this.pendingNewAccountKeys.delete(poolKey)
    this.signedInCache.delete(poolKey)
    const oldMgr = this.managers.get(poolKey)
    this.managers.delete(poolKey)
    this.managerProxyUrls.delete(poolKey)
    const oldProxy = this.smartDnsProxies.get(poolKey)
    this.smartDnsProxies.delete(poolKey)
    if (this.knownAccounts.delete(poolKey)) {
      this._writeAccountsState()
    }
    if (oldProxy) {
      await oldProxy.close().catch(() => {})
    }
    if (oldMgr) {
      await oldMgr.stop().catch(() => {})
    }
  }

  async getStatus(requestedAccountId) {
    const key = this._resolvePoolKey(requestedAccountId)
    const mgr = this._getOrCreateManager(key)
    return {
      ...mgr.getStatus(),
      hubHealthy: await mgr.checkHealth(),
      accountMode: this.accountMode,
      activeAccountId: this.activeAccountId,
      accounts: Array.from(this.knownAccounts),
      runningHubs: Array.from(this.managers.entries())
        .filter(([, m]) => Boolean(m.getActive()))
        .map(([k, m]) => ({ accountId: k, version: m.getActive().version, port: m.getActive().port })),
    }
  }

  /**
   * Reads official authentication state directly from `agy --hub` (`GetAuthStatus` + `GetUserStatus`).
   */
  async getAuthStatus(requestedAccountId, options = {}) {
    const { key, active } = await this.ensureActiveHub(requestedAccountId, options)
    const authRes = await forwardToOriginalHub(active, {
      method: "POST",
      path: RPC_GET_AUTH_STATUS,
      body: {},
      timeoutMs: 10_000,
    })
    const authResult = authRes.body?.authResult || {}
    const signedIn = authResult.hasValidAuth === true

    let email = null
    let userName = null
    let planName = null
    if (signedIn) {
      try {
        const userRes = await forwardToOriginalHub(active, {
          method: "POST",
          path: RPC_GET_USER_STATUS,
          body: {},
          timeoutMs: 8_000,
        })
        const us = userRes.body?.userStatus || {}
        email = us.email || null
        userName = us.name || null
        planName = userRes.body?.planInfo?.planName || us.planStatus?.planInfo?.planName || null
      } catch {
        // optional enrichment
      }
    }

    this.signedInCache.set(key, { signedIn, checkedAt: Date.now() })
    return {
      ok: authRes.status >= 200 && authRes.status < 300,
      signedIn,
      hasValidAuth: signedIn,
      email,
      userName,
      planName,
      authMode: authResult.authMode || null,
      projectId: authResult.projectId || null,
      licenseType: authResult.licenseType || null,
      organizationName: authResult.organizationName || null,
      uiMessage: authResult.uiMessage || null,
      accountId: key,
      accountMode: this.accountMode,
      activeAccountId: this.activeAccountId,
      accounts: Array.from(this.knownAccounts),
    }
  }

  /**
   * Synchronous zero-I/O check for whether `requestedAccountId` already has an active,
   * signed-in `agy --hub` session (prevents blocking Engine PKCE requests on IPC/hub calls).
   */
  hasCachedSignedInHub(requestedAccountId) {
    const key = this._resolvePoolKey(requestedAccountId)
    if (!this.managers.has(key)) return false
    const cached = this.signedInCache.get(key)
    return Boolean(cached && cached.signedIn === true)
  }

  /**
   * Fast check for whether `agy --hub` actively holds a valid signed-in session for `requestedAccountId`,
   * WITHOUT spawning orphan hubs for accounts managed directly via Engine PKCE OAuth.
   */
  async hasSignedInHub(requestedAccountId) {
    const key = this._resolvePoolKey(requestedAccountId)
    if (
      this.accountMode === "per_account_hub" &&
      key !== "default" &&
      !this.knownAccounts.has(key) &&
      !this.managers.has(key)
    ) {
      return false
    }
    const cached = this.signedInCache.get(key)
    if (cached && Date.now() - cached.checkedAt < 20_000) {
      return cached.signedIn
    }
    if (!this.managers.has(key) && !this.knownAccounts.has(key)) {
      return false
    }
    try {
      const st = await this.getAuthStatus(key)
      return st.signedIn === true
    } catch {
      return false
    }
  }

  /**
   * Synchronizes an account's complete profile, subscription tier, available models,
   * and multi-window quotas 100% through official `agy --hub` RPCs (zero direct Google API calls).
   */
  async syncAccount(requestedAccountId, options = {}) {
    const authStatus = await this.getAuthStatus(requestedAccountId, options)
    if (!authStatus.signedIn) {
      return {
        ok: false,
        signedIn: false,
        authStatus,
        loadCodeAssist: null,
        availableModels: null,
        quotaSummary: null,
        cascadeModelConfigData: null,
      }
    }

    const { active } = await this.ensureActiveHub(requestedAccountId, options)
    const callSafe = (path, body = {}, timeoutMs = 15_000) =>
      forwardToOriginalHub(active, { method: "POST", path, body, timeoutMs })
        .then((r) => (r.status >= 200 && r.status < 300 ? r.body : null))
        .catch(() => null)

    const [loadRaw, modelsRaw, quotaRaw, cascadeCfg] = await Promise.all([
      callSafe(RPC_GET_LOAD_CODE_ASSIST, {}),
      callSafe(RPC_GET_AVAILABLE_MODELS, { forceRefresh: true }),
      callSafe(RPC_RETRIEVE_QUOTA_SUMMARY, { forceRefresh: true }),
      callSafe(RPC_GET_CASCADE_MODEL_CONFIG, {}),
    ])

    return {
      ok: true,
      signedIn: true,
      authStatus,
      loadCodeAssist: loadRaw?.response || loadRaw || null,
      availableModels: modelsRaw?.response || modelsRaw || null,
      quotaSummary: quotaRaw?.response || quotaRaw || null,
      cascadeModelConfigData: cascadeCfg || null,
    }
  }

  /**
   * Initiates official Antigravity Google OAuth login inside `agy --hub`
   * (same exact flow as clicking "Sign In" in VS Code, switched to auth-code mode for headless/remote use).
   */
  async startLogin(requestedAccountId, options = {}) {
    const keyPreview = this._resolvePoolKey(requestedAccountId)
    if (
      this.accountMode === "per_account_hub" &&
      keyPreview !== "default" &&
      !this.knownAccounts.has(keyPreview)
    ) {
      this.pendingNewAccountKeys.add(keyPreview)
    }
    const { key, active } = await this.ensureActiveHub(requestedAccountId, options)

    // Fire official Login RPC asynchronously (it stays pending while user completes browser OAuth)
    const loginPromise = forwardToOriginalHub(active, {
      method: "POST",
      path: RPC_LOGIN,
      body: {
        unified: true,
        ...(options.enableBusinessLogin ? { enableBusinessLogin: true } : {}),
      },
      timeoutMs: 300_000,
    }).catch(() => null)
    this.pendingLoginPromises.set(key, loginPromise)

    // Switch active login session to auth-code mode (headless-safe: returns official Google OAuth URL)
    let session = null
    const deadline = Date.now() + (options.waitMs ?? 8000)
    while (Date.now() < deadline) {
      await sleep(200)
      const switched = await forwardToOriginalHub(active, {
        method: "POST",
        path: RPC_SWITCH_TO_AUTH_CODE,
        body: { openBrowser: false },
        timeoutMs: 5_000,
      }).catch(() => null)
      if (switched?.status >= 200 && switched.status < 300 && switched.body?.authUrl) {
        session = switched.body
        break
      }
      const polled = await forwardToOriginalHub(active, {
        method: "POST",
        path: RPC_GET_LOGIN_SESSION,
        body: {},
        timeoutMs: 5_000,
      }).catch(() => null)
      if (polled?.status >= 200 && polled.status < 300 && polled.body?.authUrl) {
        session = polled.body
        break
      }
    }

    return {
      ok: Boolean(session?.authUrl),
      active: Boolean(session?.active ?? session?.authUrl),
      authUrl: session?.authUrl || null,
      mode: session?.mode || "auth_code",
      accountId: key,
      accountMode: this.accountMode,
    }
  }

  async submitAuthCode(rawInput, requestedAccountId) {
    let cleanCode = String(rawInput || "").trim()
    if (cleanCode.startsWith("http://") || cleanCode.startsWith("https://")) {
      try {
        const parsed = new URL(cleanCode)
        cleanCode = parsed.searchParams.get("code") || cleanCode
      } catch {
        // use as-is
      }
    }
    cleanCode = cleanCode.split("#")[0].trim()
    if (!cleanCode) {
      throw new Error("Authorization code is required")
    }
    const { key, active } = await this.ensureActiveHub(requestedAccountId)
    const res = await forwardToOriginalHub(active, {
      method: "POST",
      path: RPC_SUBMIT_AUTH_CODE,
      body: { code: cleanCode },
      timeoutMs: 20_000,
    })
    const accepted = res.body?.accepted === true
    let retryError = res.body?.retryError || null
    let loginUiMessage = null
    if (accepted) {
      // Wait for pending Login RPC to finish code exchange + loadCodeAssist plan verification
      // (resolves immediately when Login finishes, typically 1-2s; allows up to 15s over slower proxies).
      const pending = this.pendingLoginPromises.get(key)
      if (pending) {
        const loginResult = await Promise.race([pending, sleep(15_000)])
        this.pendingLoginPromises.delete(key)
        loginUiMessage = loginResult?.body?.authResult?.uiMessage || loginResult?.body?.message || null
      }
    }
    this.signedInCache.delete(key)
    const status = await this.getAuthStatus(key)
    const cliRefusal = !status.signedIn ? this._readRecentRefusalFromCliLog(key) : null
    const effectiveUiMessage = status.uiMessage || loginUiMessage || cliRefusal || null
    if (accepted && !status.signedIn && !retryError) {
      retryError =
        effectiveUiMessage ||
        (status.authMode
          ? `Вход не завершён в agy --hub (статус: ${status.authMode}). Проверьте выбранный прокси/регион.`
          : "Аккаунт не прошёл проверку в Google Antigravity (возможно, регион заблокирован — выберите прокси в окне входа).")
    }
    if (status.signedIn === true) {
      this.pendingNewAccountKeys.delete(key)
      this.knownAccounts.add(key)
      this._writeAccountsState()
    } else if (this.pendingNewAccountKeys.has(key)) {
      // Clean up failed temporary per-account agy --hub so failed logins never leak orphan processes!
      await this._disposeTemporaryHub(key)
    }
    return {
      ok: accepted && !retryError && status.signedIn === true,
      accepted,
      retryError,
      uiMessage: effectiveUiMessage,
      status: {
        ...status,
        ...(effectiveUiMessage && !status.uiMessage ? { uiMessage: effectiveUiMessage } : {}),
      },
    }
  }

  async cancelLogin(requestedAccountId) {
    const key = this._resolvePoolKey(requestedAccountId)
    this.pendingLoginPromises.delete(key)
    if (this.managers.has(key)) {
      const active = this.managers.get(key)?.getActive()
      if (active) {
        await forwardToOriginalHub(active, {
          method: "POST",
          path: RPC_CANCEL_LOGIN,
          body: {},
          timeoutMs: 5_000,
        }).catch(() => {})
      }
    }
    if (this.pendingNewAccountKeys.has(key)) {
      await this._disposeTemporaryHub(key)
    }
    return { ok: true, accountId: key }
  }

  /**
   * Signs out inside `agy --hub` via official `AuthLogout` RPC (identical to VS Code Sign Out).
   */
  async signOut(requestedAccountId) {
    const { key, active } = await this.ensureActiveHub(requestedAccountId)
    this.pendingLoginPromises.delete(key)
    const res = await forwardToOriginalHub(active, {
      method: "POST",
      path: RPC_AUTH_LOGOUT,
      body: {},
      timeoutMs: 10_000,
    })
    this.signedInCache.delete(key)
    const status = await this.getAuthStatus(key)
    return {
      ok: res.status >= 200 && res.status < 300,
      accountId: key,
      status,
    }
  }

  /**
   * Account switching workflow supporting both config-selectable modes:
   *  - Mode A (`single_hub`): Signs out current account on the single `agy --hub` (`AuthLogout`)
   *    and optionally initiates official `Login` so the user signs in to the next account.
   *  - Mode B (`per_account_hub`): Activates/spawns the isolated `agy --hub` for `targetAccountId`
   *    with its own `--app_data_dir` and switches active pointer immediately (no re-login if already signed in).
   */
  async switchAccount({ accountId, autoStartLogin = true } = {}) {
    const targetId = sanitizeAccountId(accountId || "default")
    this.knownAccounts.add(targetId)
    this.activeAccountId = targetId
    this._writeAccountsState()

    if (this.accountMode === "single_hub") {
      await this.signOut("default")
      if (autoStartLogin) {
        const login = await this.startLogin("default")
        return {
          ok: true,
          mode: "single_hub",
          accountId: targetId,
          requiresLogin: true,
          login,
        }
      }
      return {
        ok: true,
        mode: "single_hub",
        accountId: targetId,
        requiresLogin: true,
      }
    }

    // Mode B: isolated agy --hub process & app_data_dir per account
    const { manager } = await this.ensureActiveHub(targetId)
    manager.startAutoUpdateLoop()
    const status = await this.getAuthStatus(targetId)
    if (!status.signedIn && autoStartLogin) {
      const login = await this.startLogin(targetId)
      return {
        ok: true,
        mode: "per_account_hub",
        accountId: targetId,
        requiresLogin: true,
        status,
        login,
      }
    }
    return {
      ok: true,
      mode: "per_account_hub",
      accountId: targetId,
      requiresLogin: !status.signedIn,
      status,
    }
  }
}
