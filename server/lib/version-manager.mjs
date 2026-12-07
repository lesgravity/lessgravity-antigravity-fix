import {
  compareSemver,
  DEFAULT_EXTENSION_ID,
  fetchMarketplaceVersions,
  VsixStore,
} from "./vsix-store.mjs"
import { activateAndVerifyOriginal, loadOriginalExtension, safeDeactivate } from "./loader.mjs"

/**
 * Manages the full lifecycle of the unmodified Antigravity VSIX:
 *  - Continuous update checks (latest version -> download -> activate -> verify)
 *  - Automatic notification + step-by-step rollback through earlier versions on incompatibility
 *  - Persistent cache of known-working versions so rollback works completely offline
 */
export class AntigravityVersionManager {
  constructor(options = {}) {
    if (!options.storeDir) {
      throw new Error("AntigravityVersionManager requires storeDir")
    }
    this.store = new VsixStore(options.storeDir)
    this.extensionId = options.extensionId || DEFAULT_EXTENSION_ID
    this.appSignature = options.appSignature || "lessgravity"
    this.pinnedVersion = (options.pinnedVersion || "").trim()
    this.maxCachedWorking = Math.max(1, Number(options.maxCachedWorking) || 5)
    this.checkIntervalMs = Math.max(60_000, (Number(options.checkIntervalHours) || 6) * 3600_000)
    this.fetchImpl = options.fetchImpl
    this.vscodeApi = options.vscodeApi
    this.context = options.context
    this.config = options.config || {}
    this.envOverrides = options.envOverrides || null
    this.runtimeStorageDir = options.runtimeStorageDir || null
    this.verifyHub = options.verifyHub !== false
    this.verifyCompatibility = options.verifyCompatibility
    this.seedDir = options.seedDir || null
    this.preferOfflineOnStart = options.preferOfflineOnStart === true
    this.onNotify = options.onNotify || (() => {})
    this.log = options.log || (() => {})

    this.active = null
    this.updateTimer = null
    this._mutexTail = Promise.resolve()
  }

  /**
   * Serializes all lifecycle mutations (start / checkForUpdates / rollback / stop)
   * so concurrent update checks and rollbacks can never activate two hubs at once.
   */
  _runExclusive(fn) {
    const next = this._mutexTail.then(fn, fn)
    this._mutexTail = next.catch(() => {})
    return next
  }

  getActive() {
    return this.active
  }

  getStatus() {
    const state = this.store.readState()
    return {
      activeVersion: this.active?.version || null,
      hubUrl: this.active?.hubUrl || null,
      port: this.active?.port ?? null,
      workingVersions: this.store.getOfflineWorkingVersions(),
      failedVersions: state.failedVersions,
      lastCheckAt: state.lastCheckAt,
      pinnedVersion: this.pinnedVersion || null,
    }
  }

  async checkHealth(timeoutMs = 3000) {
    if (!this.active?.hubUrl) return false
    try {
      const res = await fetch(`${this.active.hubUrl}/healthz`, {
        signal: AbortSignal.timeout(timeoutMs),
      })
      return res.ok
    } catch {
      return false
    }
  }

  async _tryActivateCandidate(version, extensionDir) {
    const loaded = loadOriginalExtension(extensionDir, {
      vscodeApi: this.vscodeApi,
      config: this.config,
      log: this.log,
      onNotify: this.onNotify,
    })
    return await activateAndVerifyOriginal(loaded, {
      context: this.context,
      storageDir: this.runtimeStorageDir || this.store.getVersionDir(version),
      config: this.config,
      envOverrides: this.envOverrides,
      verifyHub: this.verifyHub,
      verifyCompatibility: this.verifyCompatibility,
    })
  }

  async _fetchCatalogSafe() {
    try {
      const list = await fetchMarketplaceVersions({
        extensionId: this.extensionId,
        fetchImpl: this.fetchImpl,
      })
      this.store.setLastCheckAt()
      return { ok: true, versions: list }
    } catch (err) {
      this.log("warn", `Marketplace unavailable (using local cache): ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, versions: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Boots the newest compatible Antigravity VSIX.
   * If a newer version fails compatibility, notifies the user and walks backwards through
   * earlier versions (and finally offline cached working versions) until one succeeds.
   */
  start() {
    return this._runExclusive(() => this._startLocked())
  }

  async _startLocked() {
    if (this.active) return this.active

    if (this.seedDir) {
      try {
        const seeded = this.store.seedFromUnpackedDir(this.seedDir)
        if (seeded) this.log("info", `Seeded offline VSIX cache with v${seeded.version}`)
      } catch {
        // optional seed
      }
    }

    const state = this.store.readState()
    const offlineWorking = this.store.getOfflineWorkingVersions()
    const skipRemoteFetch =
      this.preferOfflineOnStart &&
      offlineWorking.length > 0 &&
      (!this.pinnedVersion || Boolean(this.store.getInstalledExtensionDir(this.pinnedVersion)))

    const catalog = skipRemoteFetch
      ? { ok: false, versions: [], error: "skipped_offline_fast_start" }
      : await this._fetchCatalogSafe()
    const byVer = new Map(catalog.versions.map((v) => [v.version, v]))

    // Build ordered candidate list: pinned -> marketplace newest..oldest -> offline known-working -> any cached
    const candidates = []
    const seen = new Set()
    const pushVer = (ver, source) => {
      if (!ver || seen.has(ver)) return
      seen.add(ver)
      candidates.push({ version: ver, descriptor: byVer.get(ver) || null, source })
    }

    if (this.pinnedVersion) {
      pushVer(this.pinnedVersion, "pinned")
    } else {
      for (const item of catalog.versions) {
        const failed = state.failedVersions[item.version]
        if (failed && failed.appSignature === this.appSignature) continue
        pushVer(item.version, "marketplace")
      }
    }

    // Offline known-working versions always included as guaranteed network-free fallback
    for (const ver of this.store.getOfflineWorkingVersions()) {
      pushVer(ver, "offline_working")
    }
    for (const ver of this.store.listCachedVersions()) {
      pushVer(ver, "local_cache")
    }

    if (candidates.length === 0) {
      throw new Error(
        `No Antigravity VSIX versions available (marketplace offline: ${catalog.error || "unreachable"}, local cache empty)`
      )
    }

    const errors = []
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]
      try {
        let extensionDir = this.store.getInstalledExtensionDir(cand.version)
        if (!extensionDir) {
          if (!cand.descriptor) {
            throw new Error(`Version ${cand.version} is not cached locally and has no Marketplace URL`)
          }
          this.log("info", `Downloading Antigravity VSIX v${cand.version}...`)
          const dl = await this.store.ensureDownloaded(cand.descriptor, {
            fetchImpl: this.fetchImpl,
          })
          extensionDir = dl.extensionDir
        }

        const activated = await this._tryActivateCandidate(cand.version, extensionDir)
        this.active = activated
        this.store.markWorking(cand.version, this.maxCachedWorking)
        this.log("info", `Activated unmodified Antigravity v${cand.version} (hub=${activated.hubUrl || "none"})`)

        if (errors.length > 0) {
          this.onNotify({
            level: "warn",
            event: "rollback_succeeded",
            version: cand.version,
            failedVersions: errors.map((e) => e.version),
            message: `Новые версии Antigravity (${errors.map((e) => e.version).join(", ")}) несовместимы — активирована рабочая v${cand.version}.`,
          })
        }
        return activated
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        errors.push({ version: cand.version, reason })
        this.store.markFailed(cand.version, reason, this.appSignature)
        const nextVer = candidates[i + 1]?.version || null
        this.log("warn", `Antigravity v${cand.version} failed (${reason}); trying earlier version: ${nextVer || "none"}`)
        this.onNotify({
          level: "warn",
          event: "version_incompatible",
          version: cand.version,
          reason,
          nextCandidate: nextVer,
          message: nextVer
            ? `Antigravity v${cand.version} несовместима (${reason}). Пробую более раннюю v${nextVer}...`
            : `Antigravity v${cand.version} несовместима (${reason}).`,
        })
      }
    }

    throw new Error(
      `All Antigravity VSIX candidates failed: ${errors.map((e) => `${e.version}: ${e.reason}`).join("; ")}`
    )
  }

  /**
   * Checks Marketplace for a newer version and applies it.
   * If the new version fails compatibility, immediately notifies the user and rolls back
   * to the previously remembered working version directly from local disk (no network needed).
   */
  checkForUpdates() {
    return this._runExclusive(async () => {
      if (this.pinnedVersion) {
        return { updated: false, version: this.active?.version || null, reason: "pinned" }
      }
      if (!this.active) {
        const booted = await this._startLocked()
        return { updated: true, version: booted.version }
      }

      const catalog = await this._fetchCatalogSafe()
      if (!catalog.ok || catalog.versions.length === 0) {
        return { updated: false, version: this.active.version, reason: "marketplace_unavailable" }
      }

      const state = this.store.readState()
      const currentVer = this.active.version
      const newerCandidates = catalog.versions.filter((item) => {
        if (compareSemver(item.version, currentVer) <= 0) return false
        const failed = state.failedVersions[item.version]
        return !(failed && failed.appSignature === this.appSignature)
      })

      if (newerCandidates.length === 0) {
        return { updated: false, version: currentVer, reason: "up_to_date" }
      }

      const previousVersion = currentVer
      const previousDir = this.store.getInstalledExtensionDir(previousVersion)

      // Deactivate current cleanly before testing newer versions on the same host
      await safeDeactivate(this.active.loaded)
      this.active = null

      for (const cand of newerCandidates) {
        try {
          const dl = await this.store.ensureDownloaded(cand, { fetchImpl: this.fetchImpl })
          const activated = await this._tryActivateCandidate(cand.version, dl.extensionDir)
          this.active = activated
          this.store.markWorking(cand.version, this.maxCachedWorking)
          this.onNotify({
            level: "info",
            event: "updated",
            previousVersion,
            version: cand.version,
            message: `Antigravity VSIX обновлён: v${previousVersion} → v${cand.version}.`,
          })
          return { updated: true, previousVersion, version: cand.version }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          this.store.markFailed(cand.version, reason, this.appSignature)
          this.onNotify({
            level: "warn",
            event: "update_incompatible",
            version: cand.version,
            reason,
            message: `Новая версия Antigravity v${cand.version} несовместима (${reason}). Выполняется откат...`,
          })
        }
      }

      // Offline rollback to the previously known-working version (zero network needed!)
      if (previousDir) {
        const restored = await this._tryActivateCandidate(previousVersion, previousDir)
        this.active = restored
        this.store.markWorking(previousVersion, this.maxCachedWorking)
        this.onNotify({
          level: "warn",
          event: "rolled_back_offline",
          version: previousVersion,
          message: `Откат выполнен оффлайн на проверенную рабочую версию Antigravity v${previousVersion}.`,
        })
        return { updated: false, rolledBack: true, version: previousVersion }
      }

      // Otherwise fall back to full offline working version search
      const fallback = await this._startLocked()
      return { updated: false, rolledBack: true, version: fallback.version }
    })
  }

  /**
   * Explicitly rolls back from the active version to an earlier working version
   * (from local offline cache first, or Marketplace if none cached).
   */
  rollback(reason = "manual_rollback") {
    return this._runExclusive(async () => {
      const failedVer = this.active?.version || null
      if (this.active) {
        await safeDeactivate(this.active.loaded)
        this.active = null
      }
      if (failedVer) {
        this.store.markFailed(failedVer, reason, this.appSignature)
      }

      // Try locally remembered working versions FIRST (100% network-independent!)
      const offlineWorking = this.store.getOfflineWorkingVersions().filter((v) => v !== failedVer)
      for (const ver of offlineWorking) {
        const dir = this.store.getInstalledExtensionDir(ver)
        if (!dir) continue
        try {
          const restored = await this._tryActivateCandidate(ver, dir)
          this.active = restored
          this.store.markWorking(ver, this.maxCachedWorking)
          this.onNotify({
            level: "warn",
            event: "rolled_back_offline",
            fromVersion: failedVer,
            version: ver,
            reason,
            message: `Откат Antigravity: v${failedVer || "?"} → v${ver} (из локального кэша).`,
          })
          return restored
        } catch (err) {
          this.store.markFailed(ver, err instanceof Error ? err.message : String(err), this.appSignature)
        }
      }

      // If no offline cached working versions remain, step back via _startLocked()
      return await this._startLocked()
    })
  }

  startAutoUpdateLoop() {
    this.stopAutoUpdateLoop()
    this.updateTimer = setInterval(() => {
      this.checkForUpdates().catch((err) => {
        this.log("warn", `Background update check error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, this.checkIntervalMs)
    if (typeof this.updateTimer.unref === "function") {
      this.updateTimer.unref()
    }
  }

  stopAutoUpdateLoop() {
    if (this.updateTimer) {
      clearInterval(this.updateTimer)
      this.updateTimer = null
    }
  }

  stop() {
    this.stopAutoUpdateLoop()
    return this._runExclusive(async () => {
      if (this.active) {
        await safeDeactivate(this.active.loaded)
        this.active = null
      }
    })
  }
}
