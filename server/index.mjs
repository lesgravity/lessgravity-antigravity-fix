import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { AntigravityAccountManager } from "./lib/auth-manager.mjs"
import { forwardToOriginalHub } from "./lib/boundary.mjs"
import { startHubBridgeServer } from "./lib/hub-protocol.mjs"

let accountManager = null
let bridgeServer = null
let oauthMode = "engine_pkce"
const bridgeToken = randomBytes(24).toString("hex")
let signalsBound = false
let consecutiveIncompatibleResponses = 0
const INCOMPATIBLE_THRESHOLD = 3

function bindShutdownSignals() {
  if (signalsBound) return
  signalsBound = true
  const shutdown = () => {
    const mgr = accountManager
    const srv = bridgeServer
    accountManager = null
    bridgeServer = null
    Promise.all([mgr?.stopAll?.().catch(() => {}), srv?.close?.().catch(() => {})]).finally(() => process.exit(0))
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}

/**
 * Lessgravity Engine Plugin Platform v2 entry point.
 *
 * 1. Routes all Antigravity model requests through the unmodified official `agy --hub`
 *    via a loopback-only bridge (`provider.beforeRequest` rewrites `v1internal:*` -> loopback bridge
 *    and strips Lessgravity's Authorization/User-Agent headers).
 * 2. Keeps authentication (`Sign In` / `Sign Out` / `GetAuthStatus`) strictly inside `agy --hub`.
 * 3. Supports config-selectable account switching:
 *    - Mode A (`single_hub`, default — matches real VS Code): one `agy --hub`, AuthLogout -> Login.
 *    - Mode B (`per_account_hub`): isolated `agy --hub` + `--app_data_dir` per account.
 */
export default {
  async onStart(ctx) {
    bindShutdownSignals()
    const cfg = (await ctx.settings.get().catch(() => ({}))) || {}
    oauthMode = cfg.oauthMode === "plugin_hub" ? "plugin_hub" : "engine_pkce"
    const dataDir = ctx.plugin.dataDir || process.cwd()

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

    accountManager = new AntigravityAccountManager({
      dataDir,
      accountMode: cfg.accountMode === "single_hub" ? "single_hub" : "per_account_hub",
      defaultAccountId: typeof cfg.defaultAccountId === "string" ? cfg.defaultAccountId : "default",
      patchLocalGeoGate: cfg.patchLocalGeoGate !== false,
      enableSmartDnsProxy: cfg.patchLocalGeoGate !== false && cfg.enableSmartDnsProxy !== false,
      cloudCodeUrl: typeof cfg.cloudCodeUrl === "string" ? cfg.cloudCodeUrl : "",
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

    bridgeServer = await startHubBridgeServer({
      bridgeToken,
      resolveHub: async (requestedAccountId, opts) => {
        if (!accountManager) return null
        const { active } = await accountManager.ensureActiveHub(requestedAccountId, opts)
        return active
      },
    })
    ctx.info(`Antigravity loopback bridge listening on ${bridgeServer.baseUrl} (mode=${accountManager.accountMode}, oauthMode=${oauthMode})`)

    // Memory optimization (RPi4 4GB): only auto-boot the heavy (~145MB) `agy --hub` process on startup when
    // `oauthMode === "plugin_hub"`. In default `engine_pkce` mode, stay at ~0MB overhead and boot lazily on demand!
    if (oauthMode === "plugin_hub") {
      accountManager
        .start()
        .then(async () => {
          const status = await accountManager?.getStatus()
          if (status) await ctx.storage.set("status", status)
        })
        .catch((err) => {
          ctx.error(`Antigravity VSIX boot failed: ${err instanceof Error ? err.message : String(err)}`)
        })
    } else {
      ctx.info("Antigravity plugin running in lazy engine_pkce mode (agy --hub deferred until plugin_hub login)")
    }
  },

  async onStop() {
    const mgr = accountManager
    const srv = bridgeServer
    accountManager = null
    bridgeServer = null
    await Promise.all([mgr?.stopAll?.().catch(() => {}), srv?.close?.().catch(() => {})])
  },

  async onAction(actionId, payload = {}, ctx) {
    if (!accountManager) {
      throw new Error("Antigravity plugin is not initialized")
    }
    const accountId = typeof payload.accountId === "string" ? payload.accountId : undefined

    if (actionId === "check_update") {
      const mgr = accountManager.getActiveManager(accountId)
      const res = await mgr.checkForUpdates()
      const status = await accountManager.getStatus(accountId)
      await ctx.storage.set("status", status).catch(() => {})
      return { ...res, status }
    }
    if (actionId === "rollback") {
      const mgr = accountManager.getActiveManager(accountId)
      const restored = await mgr.rollback("user_requested_rollback")
      const status = await accountManager.getStatus(accountId)
      await ctx.storage.set("status", status).catch(() => {})
      return { ok: true, version: restored.version, status }
    }
    if (actionId === "reapply_geo_patch") {
      const res = await accountManager.reapplyGeoPatch(accountId)
      const status = await accountManager.getStatus(accountId)
      await ctx.storage.set("status", status).catch(() => {})
      return { ...res, status }
    }
    if (actionId === "auth_status") {
      return await accountManager.getAuthStatus(accountId)
    }
    if (actionId === "auth_login") {
      return await accountManager.startLogin(accountId, payload)
    }
    if (actionId === "auth_submit_code") {
      return await accountManager.submitAuthCode(payload.code, accountId)
    }
    if (actionId === "auth_logout") {
      return await accountManager.signOut(accountId)
    }
    if (actionId === "switch_account") {
      return await accountManager.switchAccount({
        accountId,
        autoStartLogin: payload.autoStartLogin !== false,
      })
    }
    return await accountManager.getStatus(accountId)
  },

  async onHttpRequest(req) {
    if (!accountManager) {
      return { status: 503, body: { error: "Antigravity plugin not ready" } }
    }
    const body = req.body && typeof req.body === "object" ? req.body : {}
    const accountId =
      typeof body.accountId === "string"
        ? body.accountId
        : typeof req.query?.accountId === "string"
          ? req.query.accountId
          : undefined

    const proxyUrl =
      typeof body.proxyUrl === "string"
        ? body.proxyUrl
        : typeof req.query?.proxyUrl === "string"
          ? req.query.proxyUrl
          : undefined

    if (req.path === "/status") {
      const status = await accountManager.getStatus(accountId)
      return { status: 200, body: { ...status, geoPatch: accountManager.getGeoPatchStatus() } }
    }
    if (req.path === "/geo-patch/reapply" && req.method === "POST") {
      accountManager.invalidateSmartDnsCaches?.()
      const res = await accountManager.reapplyGeoPatch(accountId)
      return { status: 200, body: res }
    }
    if (req.path === "/account/sync" && req.method === "GET") {
      return { status: 200, body: await accountManager.syncAccount(accountId, { proxyUrl }) }
    }
    if (req.path === "/auth/status" && req.method === "GET") {
      return { status: 200, body: await accountManager.getAuthStatus(accountId, { proxyUrl }) }
    }
    if (req.path === "/auth/login" && req.method === "POST") {
      if (oauthMode !== "plugin_hub" && body.forcePluginHub !== true) {
        return {
          status: 200,
          body: {
            ok: true,
            delegateToEnginePkce: true,
            oauthMode,
          },
        }
      }
      return { status: 200, body: await accountManager.startLogin(accountId, { ...body, proxyUrl }) }
    }
    if (req.path === "/auth/submit-code" && req.method === "POST") {
      return { status: 200, body: await accountManager.submitAuthCode(body.code, accountId) }
    }
    if (req.path === "/auth/cancel" && req.method === "POST") {
      return { status: 200, body: await accountManager.cancelLogin(accountId) }
    }
    if (req.path === "/auth/logout" && req.method === "POST") {
      return { status: 200, body: await accountManager.signOut(accountId) }
    }
    if (req.path === "/auth/switch-account" && req.method === "POST") {
      return {
        status: 200,
        body: await accountManager.switchAccount({
          accountId,
          autoStartLogin: body.autoStartLogin !== false,
        }),
      }
    }
    if (req.path.startsWith("/hub/")) {
      const { active } = await accountManager.ensureActiveHub(accountId)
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
    /**
     * Hybrid Antigravity request router:
     *  - For accounts signed in inside `agy --hub` (`pluginManaged: true` or `hasSignedInHub === true`),
     *    routes through our loopback bridge -> unmodified `agy --hub` with `replaceHeaders: true`.
     *  - For accounts authenticated via Lessgravity's 1-click PKCE OAuth (`pluginManaged !== true` with
     *    a direct `Authorization: Bearer ...` token and no active hub session for that account),
     *    returns `null` (passthrough) so Engine sends directly via ProxyManager with multi-proxy failover.
     */
    async beforeRequest(reqCtx) {
      if (!bridgeServer || !accountManager) {
        throw new Error(
          "Официальный плагин Antigravity (agy --hub) ещё инициализируется — прямой запрос в обход плагина заблокирован."
        )
      }

      const hasDirectBearer = Boolean(reqCtx?.headers?.Authorization || reqCtx?.headers?.authorization)
      if (reqCtx?.pluginManaged === false && hasDirectBearer) {
        // Fast non-blocking passthrough for Engine PKCE accounts: never block or spawn `agy --hub`
        // unless this exact account is already actively signed in inside a running hub!
        const hubSignedIn = accountManager.hasCachedSignedInHub
          ? accountManager.hasCachedSignedInHub(reqCtx?.accountId)
          : await accountManager.hasSignedInHub(reqCtx?.accountId)
        if (!hubSignedIn) {
          return null
        }
      }

      let targetPath = "/v1internal:generateContent"
      try {
        const parsed = new URL(reqCtx.url)
        targetPath = `${parsed.pathname}${parsed.search}`
      } catch {
        // default unary path
      }

      return {
        url: `${bridgeServer.baseUrl}${targetPath}`,
        replaceHeaders: true,
        headers: {
          "Content-Type": "application/json",
          "X-Plugin-Bridge-Token": bridgeToken,
          ...(reqCtx.accountId ? { "X-Antigravity-Account-Id": String(reqCtx.accountId) } : {}),
          ...(reqCtx.proxyUrl ? { "X-Antigravity-Proxy-Url": String(reqCtx.proxyUrl) } : {}),
        },
      }
    },

    async afterResponse(resCtx, ctx) {
      if (!accountManager) return
      const mgr = accountManager.getActiveManager(resCtx.accountId)
      if (resCtx.status === 426) {
        consecutiveIncompatibleResponses = 0
        ctx.warn("Upstream returned HTTP 426 (client outdated) — checking for latest Antigravity VSIX...")
        void mgr.checkForUpdates().catch(() => {})
        return
      }
      if (resCtx.status >= 200 && resCtx.status < 300) {
        consecutiveIncompatibleResponses = 0
        return
      }
      if (resCtx.status === 400 || resCtx.status === 403) {
        // Invalidate cached Smart-DNS IP and verify local binary/JS geo-gate patch (in case agy auto-updated on disk)
        accountManager.invalidateSmartDnsCaches?.()
        void accountManager
          .reapplyGeoPatch(resCtx.accountId)
          .then((patchRes) => {
            if (patchRes?.restarted) {
              ctx.warn("Detected unpatched agy binary after HTTP 400/403 — re-patched & restarted hub")
            }
          })
          .catch(() => {})
      }
      if (resCtx.status === 403) {
        consecutiveIncompatibleResponses++
        if (consecutiveIncompatibleResponses >= INCOMPATIBLE_THRESHOLD) {
          consecutiveIncompatibleResponses = 0
          ctx.warn("Repeated HTTP 403 — triggering Antigravity VSIX update/rollback check")
          void mgr.checkForUpdates().catch(() => {})
        }
      }
    },
  },
}
