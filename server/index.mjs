import { join } from "node:path"
import { forwardToOriginalHub } from "./lib/boundary.mjs"
import { AntigravityVersionManager } from "./lib/version-manager.mjs"

let manager = null
let signalsBound = false
let consecutiveIncompatibleResponses = 0
const INCOMPATIBLE_THRESHOLD = 3

function bindShutdownSignals() {
  if (signalsBound) return
  signalsBound = true
  const shutdown = () => {
    const m = manager
    manager = null
    if (m) {
      m.stop().finally(() => process.exit(0))
    } else {
      process.exit(0)
    }
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}

/**
 * Lessgravity Engine Plugin Platform v2 entry point.
 * Runs in an isolated plugin worker process (`runtime: "cross-platform"`).
 */
export default {
  async onStart(ctx) {
    bindShutdownSignals()
    const cfg = (await ctx.settings.get().catch(() => ({}))) || {}
    const storeDir = join(ctx.plugin.dataDir || process.cwd(), "vsix-store")

    const notify = (ev) => {
      const msg = ev?.message || JSON.stringify(ev)
      if (ev?.level === "error") ctx.error(msg)
      else if (ev?.level === "warn") ctx.warn(msg)
      else ctx.info(msg)
      ctx.storage
        .get("notifications")
        .then((list) => {
          const next = [{ ...ev, ts: new Date().toISOString() }, ...(Array.isArray(list) ? list : [])].slice(0, 30)
          return ctx.storage.set("notifications", next)
        })
        .catch(() => {})
    }

    manager = new AntigravityVersionManager({
      storeDir,
      appSignature: `lessgravity-${ctx.plugin.version || "1.0"}`,
      pinnedVersion: typeof cfg.pinnedVersion === "string" ? cfg.pinnedVersion : "",
      checkIntervalHours: Number(cfg.checkIntervalHours) || 6,
      maxCachedWorking: Number(cfg.maxCachedWorking) || 5,
      config: {
        "antigravity.channel": cfg.channel === "dogfood" ? "dogfood" : "production",
      },
      log: (level, message) => ctx.log(level, message),
      onNotify: notify,
    })

    // Boot asynchronously so initial VSIX + agy binary download never hits worker init RPC timeout
    manager
      .start()
      .then((active) => {
        manager?.startAutoUpdateLoop()
        return ctx.storage.set("status", manager?.getStatus() || { activeVersion: active.version })
      })
      .catch((err) => {
        ctx.error(`Antigravity VSIX boot failed: ${err instanceof Error ? err.message : String(err)}`)
      })
  },

  async onStop() {
    if (!manager) return
    const m = manager
    manager = null
    await m.stop()
  },

  async onAction(actionId, _payload, ctx) {
    if (!manager) {
      throw new Error("Antigravity wrapper is not initialized")
    }
    if (actionId === "check_update") {
      const res = await manager.checkForUpdates()
      await ctx.storage.set("status", manager.getStatus()).catch(() => {})
      return { ...res, status: manager.getStatus() }
    }
    if (actionId === "rollback") {
      const restored = await manager.rollback("user_requested_rollback")
      await ctx.storage.set("status", manager.getStatus()).catch(() => {})
      return { ok: true, version: restored.version, status: manager.getStatus() }
    }
    return { status: manager.getStatus(), hubHealthy: await manager.checkHealth() }
  },

  async onHttpRequest(req) {
    if (!manager) {
      return { status: 503, body: { error: "Antigravity wrapper not ready" } }
    }
    if (req.path === "/status") {
      return {
        status: 200,
        body: {
          ...manager.getStatus(),
          hubHealthy: await manager.checkHealth(),
        },
      }
    }
    if (req.path.startsWith("/hub/")) {
      const active = manager.getActive()
      if (!active?.hubUrl) {
        return { status: 503, body: { error: "Original Antigravity hub is not active yet" } }
      }
      const hubSubPath = req.path.slice("/hub".length) || "/"
      return await forwardToOriginalHub(active, {
        method: req.method,
        path: hubSubPath,
        query: req.query,
        headers: req.headers,
        body: req.body,
      })
    }
    return { status: 404, body: { error: `Unknown route: ${req.path}` } }
  },

  provider: {
    // Strictly zero fabricated upstream headers — never alter original request fingerprint
    async beforeRequest() {
      return null
    },

    // Monitors upstream compatibility errors (HTTP 426 / repeated 403) and triggers VSIX update/rollback
    async afterResponse(resCtx, ctx) {
      if (!manager) return
      if (resCtx.status === 426) {
        consecutiveIncompatibleResponses = 0
        ctx.warn("Upstream returned HTTP 426 (client outdated) — checking for latest Antigravity VSIX...")
        void manager.checkForUpdates().catch(() => {})
        return
      }
      if (resCtx.status >= 200 && resCtx.status < 300) {
        consecutiveIncompatibleResponses = 0
        return
      }
      if (resCtx.status === 403) {
        consecutiveIncompatibleResponses++
        if (consecutiveIncompatibleResponses >= INCOMPATIBLE_THRESHOLD) {
          consecutiveIncompatibleResponses = 0
          ctx.warn("Repeated HTTP 403 from upstream — triggering Antigravity VSIX update/rollback check")
          void manager.checkForUpdates().catch(() => {})
        }
      }
    },
  },
}
