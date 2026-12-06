import { existsSync, readFileSync } from "node:fs"
import http from "node:http"
import Module, { createRequire } from "node:module"
import { resolve } from "node:path"
import { createHeadlessExtensionContext, createHeadlessVscodeApi } from "./vscode-shim.mjs"

let activeVscodeOverride = null
let moduleLoadPatched = false
const originalModuleLoad = Module._load
let activationEnvTail = Promise.resolve()

function withSerializedEnv(envOverrides, fn) {
  if (!envOverrides || Object.keys(envOverrides).length === 0) {
    return fn()
  }
  const run = async () => {
    const saved = {}
    for (const [k, v] of Object.entries(envOverrides)) {
      saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined
      if (v === undefined || v === null) delete process.env[k]
      else process.env[k] = String(v)
    }
    try {
      return await fn()
    } finally {
      for (const [k, prev] of Object.entries(saved)) {
        if (prev === undefined) delete process.env[k]
        else process.env[k] = prev
      }
    }
  }
  const next = activationEnvTail.then(run, run)
  activationEnvTail = next.catch(() => {})
  return next
}

function ensureModuleLoadHook() {
  if (moduleLoadPatched) return
  moduleLoadPatched = true
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "vscode" && activeVscodeOverride) {
      return activeVscodeOverride
    }
    return originalModuleLoad.call(this, request, parent, isMain)
  }
}

function hasNativeVscodeModule() {
  try {
    originalModuleLoad.call(Module, "vscode", null, false)
    return true
  } catch {
    return false
  }
}

/**
 * Reads `package.json` from an unpacked unmodified Antigravity extension directory
 * and resolves its JS entry point (`main`, normally `./extension.js`).
 */
export function readExtensionManifest(extensionDir) {
  const pkgPath = resolve(extensionDir, "package.json")
  if (!existsSync(pkgPath)) {
    throw new Error(`Missing package.json in ${extensionDir}`)
  }
  const packageJson = JSON.parse(readFileSync(pkgPath, "utf8"))
  const mainRel = packageJson.main || "./extension.js"
  const entryPath = resolve(extensionDir, mainRel)
  if (!existsSync(entryPath)) {
    throw new Error(`Extension entry point not found: ${entryPath}`)
  }
  return { packageJson, entryPath }
}

/**
 * Loads the unmodified original Antigravity extension via Node's `require()` by path.
 * Never edits or forks the original files.
 *
 * - Inside VS Code: passes real host `vscode` untouched.
 * - Outside VS Code (e.g. Lessgravity Engine): injects the minimal headless `vscode` shim.
 */
export function loadOriginalExtension(extensionDir, options = {}) {
  const { packageJson, entryPath } = readExtensionManifest(extensionDir)
  const localRequire = createRequire(entryPath)

  // Clear previously cached copy of this entry path so version switches reload cleanly
  try {
    const resolved = localRequire.resolve(entryPath)
    delete localRequire.cache[resolved]
  } catch {
    // ignore if not cached
  }

  const useHostVscode = options.vscodeApi === undefined && hasNativeVscodeModule()
  let vscodeApi = null

  if (!useHostVscode) {
    vscodeApi =
      options.vscodeApi ||
      createHeadlessVscodeApi({
        config: options.config,
        log: options.log,
        onNotify: options.onNotify,
      })
    ensureModuleLoadHook()
    activeVscodeOverride = vscodeApi
  }

  let mod
  try {
    mod = localRequire(entryPath)
  } finally {
    if (!useHostVscode) {
      activeVscodeOverride = null
    }
  }

  if (!mod || typeof mod.activate !== "function" || typeof mod.deactivate !== "function") {
    throw new Error(
      `Incompatible Antigravity extension at ${entryPath}: expected exported activate() and deactivate()`
    )
  }

  return {
    version: String(packageJson.version || "0.0.0"),
    entryPath,
    extensionDir: resolve(extensionDir),
    packageJson,
    vscodeApi,
    exports: mod,
  }
}

function probeHttp(url, options = {}) {
  return new Promise((resolvePromise) => {
    const method = options.method || "GET"
    const body = options.body ? Buffer.from(options.body, "utf8") : null
    const headers = { ...(options.headers || {}) }
    if (body) headers["Content-Length"] = String(body.byteLength)

    const req = http.request(url, { method, headers, timeout: options.timeoutMs ?? 5000 }, (res) => {
      let raw = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => {
        if (raw.length < 4096) raw += chunk
      })
      res.on("end", () => resolvePromise({ ok: true, status: res.statusCode || 0, body: raw }))
    })
    req.on("timeout", () => {
      req.destroy()
      resolvePromise({ ok: false, status: 0, error: "timeout" })
    })
    req.on("error", (err) => {
      resolvePromise({ ok: false, status: 0, error: err.message })
    })
    if (body) req.write(body)
    req.end()
  })
}

/**
 * Activates the unmodified loaded extension and verifies the live contract
 * (`{ csrfToken, port }` + optional `/healthz` probe against the hub started by original code).
 */
export async function activateAndVerifyOriginal(loaded, options = {}) {
  const storageDir = options.storageDir || resolve(loaded.extensionDir, "..", "runtime-state")
  const context =
    options.context ||
    createHeadlessExtensionContext({
      extensionDir: loaded.extensionDir,
      storageDir,
      packageJson: loaded.packageJson,
      vscodeApi: loaded.vscodeApi || createHeadlessVscodeApi({ config: options.config }),
    })

  // Keep vscode shim & optional per-account HOME env active while original activate() spawns agy --hub
  const api = await withSerializedEnv(options.envOverrides, async () => {
    const prevOverride = activeVscodeOverride
    if (loaded.vscodeApi) {
      ensureModuleLoadHook()
      activeVscodeOverride = loaded.vscodeApi
    }
    try {
      return await loaded.exports.activate(context)
    } finally {
      if (loaded.vscodeApi) {
        activeVscodeOverride = prevOverride
      }
    }
  })

  // Verify the exact API surface returned by google.google-antigravity's activate()
  if (!api || typeof api !== "object" || typeof api.csrfToken !== "string" || !api.csrfToken) {
    await safeDeactivate(loaded)
    throw new Error(
      `Antigravity v${loaded.version} returned an incompatible activate() API (missing csrfToken)`
    )
  }

  const verifyHub = options.verifyHub !== false
  const port = typeof api.port === "number" ? api.port : Number(api.port || 0)
  const envUrl = (process.env.ANTIGRAVITY_SERVER_URL || "").trim().replace(/\/+$/, "")
  const hubUrl = port > 0 ? `http://127.0.0.1:${port}` : envUrl || null

  if (verifyHub) {
    if (!hubUrl) {
      await safeDeactivate(loaded)
      throw new Error(
        `Antigravity v${loaded.version} activated without a live hub port (agy --hub did not start)`
      )
    }

    const health = await probeHttp(`${hubUrl}/healthz`, { timeoutMs: options.healthTimeoutMs ?? 5000 })
    if (!health.ok || health.status < 200 || health.status >= 300) {
      await safeDeactivate(loaded)
      throw new Error(
        `Antigravity v${loaded.version} hub healthz check failed (${health.error || `HTTP ${health.status}`})`
      )
    }

    // Verify ConnectRPC LanguageServerService responds on the same boundary used by original extension.js
    const authProbe = await probeHttp(
      `${hubUrl}/exa.language_server_pb.LanguageServerService/GetAuthStatus`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": api.csrfToken,
        },
        body: "{}",
        timeoutMs: options.healthTimeoutMs ?? 5000,
      }
    )
    if (!authProbe.ok || authProbe.status === 404 || authProbe.status >= 500) {
      await safeDeactivate(loaded)
      throw new Error(
        `Antigravity v${loaded.version} ConnectRPC boundary incompatible (${authProbe.error || `HTTP ${authProbe.status}`})`
      )
    }
  }

  // Custom app-level compatibility check if supplied by caller
  if (typeof options.verifyCompatibility === "function") {
    try {
      const ok = await options.verifyCompatibility({ loaded, api, hubUrl })
      if (ok === false) {
        throw new Error(`Compatibility probe rejected Antigravity v${loaded.version}`)
      }
    } catch (err) {
      await safeDeactivate(loaded)
      throw err
    }
  }

  return {
    version: loaded.version,
    loaded,
    context,
    api,
    hubUrl,
    csrfToken: api.csrfToken,
    get port() {
      return api.port
    },
  }
}

export async function safeDeactivate(loaded) {
  if (!loaded?.exports?.deactivate) return
  try {
    await loaded.exports.deactivate()
  } catch {
    // best-effort teardown
  }
}
