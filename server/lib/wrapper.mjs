import { homedir } from "node:os"
import { join } from "node:path"
import { forwardToOriginalHub } from "./boundary.mjs"
import { AntigravityVersionManager } from "./version-manager.mjs"

let sharedManager = null

function defaultStoreDir() {
  return (
    process.env.LESSGRAVITY_ANTIGRAVITY_FIX_DIR ||
    process.env.PLUGIN_DATA_DIR ||
    join(homedir(), ".lessgravity", "antigravity-vsix")
  )
}

/**
 * Creates a configured AntigravityVersionManager instance.
 */
export function createAntigravityWrapper(options = {}) {
  return new AntigravityVersionManager({
    storeDir: options.storeDir || defaultStoreDir(),
    ...options,
  })
}

/**
 * Standard VS Code / JS extension `activate(context)` re-export.
 * Downloads/extracts the unmodified official VSIX, loads it via JS require(),
 * invokes original `activate(context)`, starts background update checks,
 * and returns the original extension's exact `{ csrfToken, get port() }` API.
 */
export async function activate(context, options = {}) {
  sharedManager = createAntigravityWrapper({
    context,
    storeDir: options.storeDir || context?.globalStorageUri?.fsPath || defaultStoreDir(),
    ...options,
  })

  const active = await sharedManager.start()
  if (options.autoUpdate !== false) {
    sharedManager.startAutoUpdateLoop()
  }

  // Re-export the exact original extension API surface (`{ csrfToken, get port() }`)
  // dynamically pointing at whichever version is currently active (including after hot-update/rollback).
  return {
    get csrfToken() {
      return sharedManager?.getActive()?.csrfToken ?? active.csrfToken
    },
    get port() {
      return sharedManager?.getActive()?.port ?? active.port
    },
  }
}

/**
 * Standard VS Code / JS extension `deactivate()` re-export.
 * Stops update checks and delegates cleanly to original `deactivate()`.
 */
export async function deactivate() {
  if (!sharedManager) return
  const mgr = sharedManager
  sharedManager = null
  await mgr.stop()
}

export function getVersionManager() {
  return sharedManager
}

export async function forwardModelRequest(request) {
  const active = sharedManager?.getActive()
  return await forwardToOriginalHub(active, request)
}

export { AntigravityVersionManager }
