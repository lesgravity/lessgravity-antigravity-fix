"use strict"

let esmPromise = null

function loadEsm() {
  if (!esmPromise) {
    esmPromise = import("./wrapper.mjs")
  }
  return esmPromise
}

/**
 * CommonJS entry point (compatible with VS Code extension host `main` and Node `require()`).
 * Delegates directly to the ESM wrapper without modifying the original Antigravity VSIX.
 */
async function activate(context, options) {
  const mod = await loadEsm()
  return await mod.activate(context, options)
}

async function deactivate() {
  const mod = await loadEsm()
  return await mod.deactivate()
}

module.exports = { activate, deactivate }
