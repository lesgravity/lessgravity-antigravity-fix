import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { deflateRawSync } from "node:zlib"
import { forwardToOriginalHub, resolveSafeHubUrl } from "../server/lib/boundary.mjs"
import serverPlugin from "../server/index.mjs"
import { activateAndVerifyOriginal, loadOriginalExtension, safeDeactivate } from "../server/lib/loader.mjs"
import { AntigravityVersionManager } from "../server/lib/version-manager.mjs"
import { extractZipBuffer } from "../server/lib/vsix-store.mjs"
import { activate, deactivate } from "../server/lib/wrapper.mjs"

/**
 * Minimal standard ZIP builder for creating realistic VSIX archives in tests.
 */
function buildZip(files, compress = true) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8")
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")
    const compBuf = compress ? deflateRawSync(rawBuf) : rawBuf
    const method = compress ? 8 : 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    localParts.push(local, nameBuf, compBuf)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(compBuf.length, 20)
    central.writeUInt32LE(rawBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + compBuf.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

/**
 * Generates an unmodified mock `google.google-antigravity` VSIX whose `extension.js`
 * matches the real extension's exact contract (`Object.assign(exports, require('vscode'))`,
 * `activate()` returning `{ csrfToken, get port() }`, and a local HTTP hub).
 */
function makeMockAntigravityVsix(version, mode = "ok") {
  const pkg = {
    name: "google-antigravity",
    publisher: "google",
    version,
    main: "./extension.js",
    engines: { vscode: "^1.80.0" },
  }

  const extSource = `
const http = require("node:http");
const vscodeCopy = {};
Object.assign(vscodeCopy, require("vscode"));
// Mirrors real extension.js line 45811: uses Uri.parse at require-time!
const _logUri = vscodeCopy.Uri.parse("jetski-log://logs/jetski.log");

let server = null;
let currentPort = undefined;
const csrfToken = "csrf_${version.replace(/\./g, "_")}";

exports.activate = async function activate(context) {
  if (${JSON.stringify(mode)} === "throw_activate") {
    throw new Error("Incompatible host API in ${version}");
  }
  if (${JSON.stringify(mode)} === "bad_api") {
    return { wrong: true };
  }
  server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      if (${JSON.stringify(mode)} === "unhealthy") {
        res.writeHead(500);
        res.end("unhealthy");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)}, logUri: _logUri.toString() }));
      return;
    }
    if (req.url === "/exa.language_server_pb.LanguageServerService/GetAuthStatus") {
      if (req.headers["x-codeium-csrf-token"] !== csrfToken) {
        res.writeHead(401);
        res.end("bad csrf");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
      return;
    }
    if (req.url === "/exa.language_server_pb.LanguageServerService/Generate") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          handledByOriginalVersion: ${JSON.stringify(version)},
          csrfOk: req.headers["x-codeium-csrf-token"] === csrfToken,
          echo: body ? JSON.parse(body) : null,
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  currentPort = server.address().port;
  return {
    csrfToken,
    get port() {
      return currentPort;
    },
  };
};

exports.deactivate = async function deactivate() {
  if (server) {
    await new Promise((r) => server.close(r));
    server = null;
    currentPort = undefined;
  }
};
`

  return buildZip({
    "extension/package.json": JSON.stringify(pkg, null, 2),
    "extension/extension.js": extSource,
  })
}

function createMockMarketplaceFetch(versionDefs) {
  let offline = false
  const byUrl = new Map()
  const versions = versionDefs.map((d) => {
    const url = `https://mock.vsassets.io/google-antigravity/${d.version}/package.vsix`
    byUrl.set(url, d.vsixBuf)
    return {
      version: d.version,
      targetPlatform: "universal",
      lastUpdated: "2026-12-06T00:00:00Z",
      files: [{ assetType: "Microsoft.VisualStudio.Services.VSIXPackage", source: url }],
    }
  })

  const fetchImpl = async (url) => {
    if (offline) throw new Error("ENETUNREACH (simulated offline)")
    const u = String(url)
    if (u.includes("extensionquery")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ extensions: [{ publisher: { publisherName: "google" }, extensionName: "google-antigravity", versions }] }],
        }),
      }
    }
    const buf = byUrl.get(u)
    if (!buf) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    }
  }

  return {
    fetchImpl,
    setOffline: (val) => {
      offline = Boolean(val)
    },
    addVersion: (version, vsixBuf) => {
      const url = `https://mock.vsassets.io/google-antigravity/${version}/package.vsix`
      byUrl.set(url, vsixBuf)
      versions.unshift({
        version,
        targetPlatform: "universal",
        lastUpdated: new Date().toISOString(),
        files: [{ assetType: "Microsoft.VisualStudio.Services.VSIXPackage", source: url }],
      })
    },
  }
}

describe("lessgravity-antigravity-fix — VSIX Loader, Re-export, Auto-Update & Offline Rollback", () => {
  it("1. Extracts VSIX archives purely in Node and rejects Zip-Slip traversal", () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-zip-"))
    try {
      const validZip = buildZip({
        "extension/package.json": '{"version":"1.14.0"}',
        "extension/extension.js": "module.exports = {}",
      })
      const count = extractZipBuffer(validZip, dir)
      assert.equal(count, 2)
      assert.ok(existsSync(join(dir, "extension", "extension.js")))

      const evilZip = buildZip({ "../escape.txt": "bad" }, false)
      assert.throws(() => extractZipBuffer(evilZip, dir), /Unsafe VSIX/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("2. Walks backwards on incompatible newer versions, notifies, and routes model requests through unmodified original hub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-fallback-"))
    const notifications = []
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.16.0", vsixBuf: makeMockAntigravityVsix("1.16.0", "throw_activate") },
      { version: "1.15.0", vsixBuf: makeMockAntigravityVsix("1.15.0", "unhealthy") },
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
      { version: "1.13.0", vsixBuf: makeMockAntigravityVsix("1.13.0", "ok") },
    ])

    const mgr = new AntigravityVersionManager({
      storeDir: dir,
      fetchImpl: mockMarket.fetchImpl,
      onNotify: (ev) => notifications.push(ev),
    })

    try {
      const active = await mgr.start()
      assert.equal(active.version, "1.14.0")
      assert.ok(active.port > 0)
      assert.equal(active.csrfToken, "csrf_1_14_0")

      // Must have emitted incompatibility notifications for 1.16.0 & 1.15.0 and rollback success for 1.14.0
      assert.ok(notifications.some((n) => n.event === "version_incompatible" && n.version === "1.16.0"))
      assert.ok(notifications.some((n) => n.event === "version_incompatible" && n.version === "1.15.0"))
      assert.ok(notifications.some((n) => n.event === "rollback_succeeded" && n.version === "1.14.0"))

      // Model request flows cleanly through unmodified original hub
      const resp = await forwardToOriginalHub(active, {
        method: "POST",
        path: "/exa.language_server_pb.LanguageServerService/Generate",
        body: { prompt: "ping" },
      })
      assert.equal(resp.status, 200)
      assert.deepEqual(resp.body, {
        handledByOriginalVersion: "1.14.0",
        csrfOk: true,
        echo: { prompt: "ping" },
      })
    } finally {
      await mgr.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("3. Continuously updates to newer compatible version, rejects broken update, and rolls back 100% OFFLINE using cached working versions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-update-offline-"))
    const notifications = []
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.13.0", vsixBuf: makeMockAntigravityVsix("1.13.0", "ok") },
    ])

    const mgr = new AntigravityVersionManager({
      storeDir: dir,
      fetchImpl: mockMarket.fetchImpl,
      onNotify: (ev) => notifications.push(ev),
    })

    try {
      // Boot on 1.13.0 -> remembered in workingVersions
      const v13 = await mgr.start()
      assert.equal(v13.version, "1.13.0")
      assert.deepEqual(mgr.getStatus().workingVersions, ["1.13.0"])

      // Marketplace releases 1.14.0 (working) -> checkForUpdates upgrades smoothly
      mockMarket.addVersion("1.14.0", makeMockAntigravityVsix("1.14.0", "ok"))
      const up1 = await mgr.checkForUpdates()
      assert.equal(up1.updated, true)
      assert.equal(up1.version, "1.14.0")
      assert.deepEqual(mgr.getStatus().workingVersions, ["1.14.0", "1.13.0"])

      // Marketplace releases 1.15.0 (broken API) -> checkForUpdates notifies & rolls back to 1.14.0 offline
      mockMarket.addVersion("1.15.0", makeMockAntigravityVsix("1.15.0", "bad_api"))
      const up2 = await mgr.checkForUpdates()
      assert.equal(up2.updated, false)
      assert.equal(up2.rolledBack, true)
      assert.equal(up2.version, "1.14.0")
      assert.ok(notifications.some((n) => n.event === "update_incompatible" && n.version === "1.15.0"))

      // Disconnect network completely -> explicit rollback MUST succeed offline to cached 1.13.0!
      mockMarket.setOffline(true)
      const restored = await mgr.rollback("runtime_403_compat")
      assert.equal(restored.version, "1.13.0")
      assert.equal(mgr.getActive().csrfToken, "csrf_1_13_0")
      assert.ok(notifications.some((n) => n.event === "rolled_back_offline" && n.version === "1.13.0"))
    } finally {
      await mgr.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("4. Re-exports standard activate/deactivate wrapper API in both ESM and CJS entry points", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-reexport-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
    ])
    try {
      const api = await activate(undefined, {
        storeDir: dir,
        fetchImpl: mockMarket.fetchImpl,
        autoUpdate: false,
      })
      assert.equal(api.csrfToken, "csrf_1_14_0")
      assert.ok(typeof api.port === "number" && api.port > 0)
      await deactivate()

      // Verify CJS entry point loads cleanly via require()
      const req = createRequire(import.meta.url)
      const cjs = req("../server/lib/wrapper.cjs")
      assert.equal(typeof cjs.activate, "function")
      assert.equal(typeof cjs.deactivate, "function")
    } finally {
      await deactivate()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("5. Loads & activates real installed google.google-antigravity extension.js unmodified via JS require() (when present locally)", async () => {
    const extRoot = join(homedir(), ".vscode", "extensions")
    if (!existsSync(extRoot)) return
    const match = readdirSync(extRoot)
      .filter((d) => d.startsWith("google.google-antigravity-"))
      .sort()
      .pop()
    if (!match) return

    const http = await import("node:http")
    const mockHub = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200)
        res.end("ok")
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ authResult: { hasValidAuth: false } }))
    })
    await new Promise((r) => mockHub.listen(0, "127.0.0.1", r))
    const prevEnvUrl = process.env.ANTIGRAVITY_SERVER_URL
    process.env.ANTIGRAVITY_SERVER_URL = `http://127.0.0.1:${mockHub.address().port}`
    const tmpDir = mkdtempSync(join(tmpdir(), "lg-ag-real-"))

    try {
      const loaded = loadOriginalExtension(join(extRoot, match))
      assert.equal(typeof loaded.exports.activate, "function")
      assert.equal(typeof loaded.exports.deactivate, "function")
      assert.match(loaded.version, /^\d+\.\d+\.\d+/)

      const activated = await activateAndVerifyOriginal(loaded, {
        storageDir: tmpDir,
        verifyHub: true,
      })
      assert.ok(activated.csrfToken.length >= 16)
      await safeDeactivate(loaded)
    } finally {
      if (prevEnvUrl === undefined) delete process.env.ANTIGRAVITY_SERVER_URL
      else process.env.ANTIGRAVITY_SERVER_URL = prevEnvUrl
      mockHub.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("6. Rejects SSRF / origin escapes in hub proxy and injects zero fabricated upstream headers", async () => {
    // Must reject protocol-relative, absolute URL, backslash, and non-loopback hub targets
    assert.throws(() => resolveSafeHubUrl("http://127.0.0.1:43097", "//evil.com/steal"), /Unsafe hub path/i)
    assert.throws(() => resolveSafeHubUrl("http://127.0.0.1:43097", "https://evil.com/steal"), /Unsafe hub path/i)
    assert.throws(() => resolveSafeHubUrl("http://127.0.0.1:43097", "\\\\evil.com\\x"), /Unsafe hub path/i)
    assert.throws(() => resolveSafeHubUrl("http://10.0.0.5:43097", "/healthz"), /non-loopback/i)

    const safe = resolveSafeHubUrl("http://127.0.0.1:43097", "/exa.language_server_pb.LanguageServerService/GetAuthStatus", {
      alt: "json",
    })
    assert.equal(safe.origin, "http://127.0.0.1:43097")
    assert.equal(safe.searchParams.get("alt"), "json")

    // provider.beforeRequest MUST return null (never invent non-Google headers)
    const beforeRes = await serverPlugin.provider.beforeRequest({
      provider: "antigravity",
      headers: { Authorization: "Bearer tok" },
    })
    assert.equal(beforeRes, null)
  })

  it("7. Serializes concurrent lifecycle mutations via mutex and reports accurate checkHealth()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-mutex-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
      { version: "1.13.0", vsixBuf: makeMockAntigravityVsix("1.13.0", "ok") },
    ])
    const mgr = new AntigravityVersionManager({
      storeDir: dir,
      fetchImpl: mockMarket.fetchImpl,
    })

    try {
      const active = await mgr.start()
      assert.equal(active.version, "1.14.0")
      assert.equal(await mgr.checkHealth(), true)

      // Fire concurrent checkForUpdates() + rollback() -> must serialize cleanly without crashing
      const [upRes, rbRes] = await Promise.all([mgr.checkForUpdates(), mgr.rollback("concurrent_test")])
      assert.equal(upRes.updated, false)
      assert.equal(rbRes.version, "1.13.0")
      assert.equal(mgr.getActive().version, "1.13.0")
      assert.equal(await mgr.checkHealth(), true)

      await mgr.stop()
      assert.equal(await mgr.checkHealth(), false)
    } finally {
      await mgr.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
