import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { deflateRawSync } from "node:zlib"
import { AntigravityAccountManager } from "../server/lib/auth-manager.mjs"
import {
  inspectBinaryPatchStatus,
  patchAntigravityBinary,
  syncExtensionJsGeoPatch,
  syncIsolatedAgyBinaryPatch,
  unpatchAntigravityBinary,
} from "../server/lib/binary-patcher.mjs"
import { forwardToOriginalHub, resolveSafeHubUrl } from "../server/lib/boundary.mjs"
import { encodeConnectFrame, startHubBridgeServer } from "../server/lib/hub-protocol.mjs"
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
let signedInEmail = null;
let loginActive = false;

function encodeFrame(obj, flags = 0) {
  const p = Buffer.from(JSON.stringify(obj), "utf8");
  const h = Buffer.alloc(5);
  h.writeUInt8(flags, 0);
  h.writeUInt32BE(p.byteLength, 1);
  return Buffer.concat([h, p]);
}

exports.activate = async function activate(context) {
  if (${JSON.stringify(mode)} === "throw_activate") {
    throw new Error("Incompatible host API in ${version}");
  }
  if (${JSON.stringify(mode)} === "bad_api") {
    return { wrong: true };
  }
  const cfg = vscodeCopy.workspace?.getConfiguration?.("antigravity");
  const serverArgs = cfg?.inspect?.("serverArgs")?.globalValue || [];
  server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      if (${JSON.stringify(mode)} === "unhealthy") {
        res.writeHead(500);
        res.end("unhealthy");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)}, serverArgs, logUri: _logUri.toString() }));
      return;
    }
    if (req.headers["x-codeium-csrf-token"] !== csrfToken) {
      res.writeHead(401);
      res.end("bad csrf");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBuf = Buffer.concat(chunks);
      const rawStr = rawBuf.toString("utf8");
      const jsonBody = (() => { try { return JSON.parse(rawStr); } catch { return {}; } })();

      if (req.url === "/exa.language_server_pb.LanguageServerService/GetAuthStatus") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ authResult: { hasValidAuth: Boolean(signedInEmail), authMode: "unified" } }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetUserStatus") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ userStatus: { email: signedInEmail, name: signedInEmail || "" }, planInfo: { planName: "Pro" } }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/Login") {
        loginActive = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ authResult: { hasValidAuth: false } }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/SwitchLoginToAuthCode" ||
          req.url === "/exa.language_server_pb.LanguageServerService/GetLoginSession") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ active: loginActive, authUrl: loginActive ? "https://accounts.google.com/o/oauth2/mock?port=" + currentPort : "", mode: "auth_code" }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/SubmitLoginAuthCode") {
        signedInEmail = (jsonBody.code || "user") + "@example.com";
        loginActive = false;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, retryError: "" }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/CancelLogin") {
        loginActive = false;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/AuthLogout") {
        signedInEmail = null;
        loginActive = false;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetLoadCodeAssist") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          response: {
            cloudaicompanionProject: "proj-agy-1",
            paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
          },
        }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetAvailableModels") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          response: {
            models: {
              "gemini-4-neon": {
                displayName: "Gemini 4 Neon",
                quotaInfo: { remainingFraction: 0.92, resetTime: "2026-12-07T06:00:00Z" },
              },
              "gemini-2.5-pro": {
                displayName: "Gemini 2.5 Pro",
                quotaInfo: { remainingFraction: 1.0, resetTime: "2026-12-07T06:00:00Z" },
              },
            },
          },
        }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ response: { quotaGroups: [] } }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          clientModelConfigs: [
            {
              label: "Gemini 4 Neon",
              modelId: "gemini-4-neon",
              modelOrAlias: { model: "MODEL_PLACEHOLDER_M77" },
            },
            {
              label: "Gemini 2.5 Pro",
              modelId: "gemini-2.5-pro",
              modelOrAlias: { model: "MODEL_GOOGLE_GEMINI_2_5_PRO" },
            },
          ],
        }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetModelResponse") {
        if (Array.isArray(jsonBody.messages) && jsonBody.messages.length > 0 && (jsonBody.prompt || jsonBody.media)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "invalid_argument", message: "messages cannot be combined with prompt or media" }));
          return;
        }
        if (jsonBody.model && !/^MODEL_[A-Z0-9_]+$/.test(jsonBody.model)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "invalid_argument", message: "invalid enum value for model: " + jsonBody.model }));
          return;
        }
        if (jsonBody.thinkingLevel && !/^GET_MODEL_RESPONSE_THINKING_LEVEL_/.test(jsonBody.thinkingLevel)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "invalid_argument", message: "invalid enum value for thinkingLevel: " + jsonBody.thinkingLevel }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          response: "Unary reply from " + ${JSON.stringify(version)} + " model=" + jsonBody.model + " lvl=" + (jsonBody.thinkingLevel || ""),
          thinking: "step-by-step",
          thinkingSignature: "sig_123",
          servedModel: jsonBody.model || "MODEL_GOOGLE_GEMINI_2_5_PRO",
          toolCalls: Array.isArray(jsonBody.tools) && jsonBody.tools.length > 0
            ? [{ id: "tc_1", name: jsonBody.tools[0].name, argumentsJson: '{"x":1}', thinkingSignature: "sig_123" }]
            : [],
          usage: { inputTokens: 42, responseOutputTokens: 17, thinkingOutputTokens: 9, cacheReadTokens: 5 },
        }));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/StreamModelResponse") {
        // Parse 5-byte ConnectRPC request envelope
        const reqLen = rawBuf.length >= 5 ? rawBuf.readUInt32BE(1) : 0;
        const reqJson = reqLen > 0 ? JSON.parse(rawBuf.subarray(5, 5 + reqLen).toString("utf8")) : {};
        if (Array.isArray(reqJson.messages) && reqJson.messages.length > 0 && (reqJson.prompt || reqJson.media)) {
          res.writeHead(200, { "Content-Type": "application/connect+json" });
          res.end(encodeFrame({ error: { code: "invalid_argument", message: "messages cannot be combined with prompt or media" } }, 0x02));
          return;
        }
        if (reqJson.model && !/^MODEL_[A-Z0-9_]+$/.test(reqJson.model)) {
          res.writeHead(200, { "Content-Type": "application/connect+json" });
          res.end(encodeFrame({ error: { code: "invalid_argument", message: "bad enum: " + reqJson.model } }, 0x02));
          return;
        }
        const lastMsgText = Array.isArray(reqJson.messages) && reqJson.messages.length > 0
          ? reqJson.messages[reqJson.messages.length - 1]?.text
          : reqJson.prompt;
        res.writeHead(200, { "Content-Type": "application/connect+json" });
        res.write(encodeFrame({ deltaThinking: "thinking..." }, 0x00));
        res.write(encodeFrame({ deltaText: "Hello " }, 0x00));
        res.write(encodeFrame({ deltaText: (lastMsgText || "world") + " [" + reqJson.model + "]" }, 0x00));
        res.end(encodeFrame({}, 0x02));
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/Generate") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          handledByOriginalVersion: ${JSON.stringify(version)},
          csrfOk: true,
          echo: jsonBody,
        }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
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

    // provider.beforeRequest MUST fail-closed when hub bridge is not started (never leak direct cloudcode-pa fallback!)
    await assert.rejects(
      () =>
        serverPlugin.provider.beforeRequest({
          provider: "antigravity",
          headers: { Authorization: "Bearer tok" },
        }),
      /заблокирован|not ready|инициализируется/i
    )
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

  it("8. Bridges Gemini unary/tool-calls and ConnectRPC 5-byte StreamModelResponse through unmodified agy --hub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-bridge-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
    ])
    const mgr = new AntigravityVersionManager({ storeDir: dir, fetchImpl: mockMarket.fetchImpl })
    let bridge = null

    try {
      const active = await mgr.start()
      bridge = await startHubBridgeServer({
        bridgeToken: "secret_bridge_tok",
        resolveHub: async () => active,
      })

      // 0) Before sign-in, bridge MUST return HTTP 401 with a clear message (never HTTP 502 / MODEL_UNSPECIFIED!)
      const unauthRes = await fetch(`${bridge.baseUrl}/v1internal:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Plugin-Bridge-Token": "secret_bridge_tok" },
        body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [{ role: "user", parts: [{ text: "Hi" }] }] } }),
      })
      assert.equal(unauthRes.status, 401)
      const unauthJson = await unauthRes.json()
      assert.ok(/не авторизован/i.test(unauthJson.error?.message || ""))

      // Sign in the mock hub natively
      await forwardToOriginalHub(active, {
        method: "POST",
        path: "/exa.language_server_pb.LanguageServerService/SubmitLoginAuthCode",
        body: { code: "bridge_user" },
      })

      // 1) Streaming text request -> ConnectRPC StreamModelResponse -> Gemini SSE
      const sseRes = await fetch(`${bridge.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plugin-Bridge-Token": "secret_bridge_tok",
        },
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          request: {
            systemInstruction: { parts: [{ text: "Be concise" }] },
            contents: [{ role: "user", parts: [{ text: "Antigravity" }] }],
          },
        }),
      })
      assert.equal(sseRes.status, 200)
      const sseText = await sseRes.text()
      assert.ok(sseText.includes('"thought":true'))
      assert.ok(sseText.includes('"text":"thinking..."'))
      assert.ok(sseText.includes('"text":"Hello "'))
      assert.ok(sseText.includes('"text":"Antigravity [MODEL_GOOGLE_GEMINI_2_5_PRO]"'))

      // 2) Tool-calling request -> GetModelResponse unary -> Gemini JSON with functionCall + usage
      const toolRes = await fetch(`${bridge.baseUrl}/v1internal:generateContent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plugin-Bridge-Token": "secret_bridge_tok",
        },
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          request: {
            contents: [{ role: "user", parts: [{ text: "Run tool" }] }],
            tools: [{ functionDeclarations: [{ name: "read_file", description: "Read", parameters: { type: "object" } }] }],
          },
        }),
      })
      assert.equal(toolRes.status, 200)
      const toolJson = await toolRes.json()
      const parts = toolJson.response.candidates[0].content.parts
      assert.ok(parts.some((p) => p.functionCall?.name === "read_file" && p.thoughtSignature === "sig_123"))
      assert.equal(toolJson.response.usageMetadata.promptTokenCount, 42)
      assert.equal(toolJson.response.usageMetadata.candidatesTokenCount, 17)
      assert.equal(toolJson.response.usageMetadata.cachedContentTokenCount, 5)
    } finally {
      await bridge?.close?.()
      await mgr.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("9. Manages native auth in plugin and supports both Mode A (single_hub) and Mode B (per_account_hub)", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "lg-ag-mode-a-"))
    const dirB = mkdtempSync(join(tmpdir(), "lg-ag-mode-b-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
    ])

    const mgrA = new AntigravityAccountManager({
      dataDir: dirA,
      accountMode: "single_hub",
      fetchImpl: mockMarket.fetchImpl,
    })
    const mgrB = new AntigravityAccountManager({
      dataDir: dirB,
      accountMode: "per_account_hub",
      fetchImpl: mockMarket.fetchImpl,
    })

    try {
      // --- Mode A: single agy --hub (like VS Code), sign in -> sign out -> switch account on SAME port ---
      const hubA1 = await mgrA.start()
      const st0 = await mgrA.getAuthStatus()
      assert.equal(st0.signedIn, false)

      const login1 = await mgrA.startLogin()
      assert.equal(login1.ok, true)
      assert.ok(login1.authUrl.includes("accounts.google.com"))

      const sub1 = await mgrA.submitAuthCode("alice")
      assert.equal(sub1.accepted, true)
      assert.equal(sub1.status.signedIn, true)
      assert.equal(sub1.status.email, "alice@example.com")

      // Switch account in Mode A: AuthLogout + Login on the EXACT same hub port
      const swA = await mgrA.switchAccount({ accountId: "bob", autoStartLogin: true })
      assert.equal(swA.mode, "single_hub")
      assert.equal(swA.requiresLogin, true)
      assert.ok(swA.login.authUrl.includes(String(hubA1.port)))
      const sub2 = await mgrA.submitAuthCode("bob")
      assert.equal(sub2.status.email, "bob@example.com")
      assert.equal((await mgrA.getStatus()).runningHubs.length, 1)

      // --- Mode B: separate agy --hub process & app_data_dir per account ---
      await mgrB.start()
      await mgrB.startLogin("default")
      await mgrB.submitAuthCode("personal")

      const swB = await mgrB.switchAccount({ accountId: "work", autoStartLogin: true })
      assert.equal(swB.mode, "per_account_hub")
      assert.equal(swB.requiresLogin, true)
      await mgrB.submitAuthCode("work_acct", "work")

      // Now BOTH isolated hubs are running on distinct ports and switching back needs ZERO re-login!
      const statusB = await mgrB.getStatus()
      assert.equal(statusB.runningHubs.length, 2)
      assert.notEqual(statusB.runningHubs[0].port, statusB.runningHubs[1].port)

      const swBack = await mgrB.switchAccount({ accountId: "default", autoStartLogin: true })
      assert.equal(swBack.requiresLogin, false)
      assert.equal(swBack.status.email, "personal@example.com")
    } finally {
      await mgrA.stopAll()
      await mgrB.stopAll()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    }
  })

  it("10. Resolves gemini-4-neon (and effort variants) to exact Model enum, syncs models/quotas via agy --hub & hides manual auth buttons", async () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "lessgravity-plugin.json"), "utf8"))
    const actionIds = (manifest.ui?.actions || []).map((a) => a.id)
    assert.deepEqual(actionIds, ["check_update", "rollback", "reapply_geo_patch"])

    const dir = mkdtempSync(join(tmpdir(), "lg-ag-neon-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
    ])
    const mgr = new AntigravityAccountManager({
      dataDir: dir,
      accountMode: "per_account_hub",
      fetchImpl: mockMarket.fetchImpl,
    })
    let bridge = null

    try {
      await mgr.startLogin("acc_neon_1")
      const sub = await mgr.submitAuthCode("https://antigravity.google/oauth-callback?code=neon_user&state=xyz", "acc_neon_1")
      assert.equal(sub.ok, true)
      assert.equal(sub.status.email, "neon_user@example.com")

      // Full account sync strictly through agy --hub (GetLoadCodeAssist + GetAvailableModels + RetrieveUserQuotaSummary)
      const sync = await mgr.syncAccount("acc_neon_1")
      assert.equal(sync.ok, true)
      assert.equal(sync.loadCodeAssist?.cloudaicompanionProject, "proj-agy-1")
      assert.ok(sync.availableModels?.models?.["gemini-4-neon"])

      bridge = await startHubBridgeServer({
        bridgeToken: "tok_neon",
        resolveHub: async (accId) => (await mgr.ensureActiveHub(accId)).active,
      })

      // Stream gemini-4-neon-high -> resolves to MODEL_PLACEHOLDER_M77 + GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH!
      const sseRes = await fetch(`${bridge.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plugin-Bridge-Token": "tok_neon",
          "X-Antigravity-Account-Id": "acc_neon_1",
        },
        body: JSON.stringify({
          model: "gemini-4-neon-high",
          request: {
            contents: [{ role: "user", parts: [{ text: "Test Neon" }] }],
          },
        }),
      })
      assert.equal(sseRes.status, 200)
      const sseText = await sseRes.text()
      assert.ok(sseText.includes("MODEL_PLACEHOLDER_M77"), `Expected MODEL_PLACEHOLDER_M77 in SSE, got: ${sseText}`)

      // Unary gemini-4-neon-high -> verifies exact Model enum + exact GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH + ModelUsageStats
      const unaryRes = await fetch(`${bridge.baseUrl}/v1internal:generateContent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plugin-Bridge-Token": "tok_neon",
          "X-Antigravity-Account-Id": "acc_neon_1",
        },
        body: JSON.stringify({
          model: "gemini-4-neon-high",
          request: {
            contents: [{ role: "user", parts: [{ text: "Hello Neon" }] }],
          },
        }),
      })
      assert.equal(unaryRes.status, 200)
      const unaryJson = await unaryRes.json()
      const textPart = unaryJson.response.candidates[0].content.parts.find((p) => !p.thought && p.text)
      assert.ok(textPart.text.includes("model=MODEL_PLACEHOLDER_M77"))
      assert.ok(textPart.text.includes("lvl=GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH"))
      assert.equal(unaryJson.response.usageMetadata.thoughtsTokenCount, 9)
    } finally {
      await bridge?.close?.()
      await mgr.stopAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("11. Injects AG_LS_PROXY, extracts cli.log refusal text, and disposes orphan hub on failed login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-refusal-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
    ])
    const mgr = new AntigravityAccountManager({
      dataDir: dir,
      accountMode: "per_account_hub",
      fetchImpl: mockMarket.fetchImpl,
    })
    try {
      await mgr.startLogin("acc_geo_fail", { proxyUrl: "http://127.0.0.1:20106" })
      const spawned = mgr.managers.get("acc_geo_fail")
      assert.ok(spawned)
      assert.equal(spawned.envOverrides.HTTPS_PROXY, "http://127.0.0.1:20106")
      assert.equal(spawned.envOverrides.AG_LS_PROXY, "http://127.0.0.1:20106")
      assert.equal(spawned.envOverrides.AGY_LLM_GATEWAY_PROXY_URL, "http://127.0.0.1:20106")

      // Write a synthetic plans.go refusal line to isolated cli.log
      const cliLogDir = join(dir, "accounts", "acc_geo_fail", "home", ".gemini", "antigravity-acc_geo_fail")
      mkdirSync(cliLogDir, { recursive: true })
      writeFileSync(
        join(cliLogDir, "cli.log"),
        'W1207 00:00:00 plans.go:230] refusal="Your current account is not eligible for Antigravity, because it is not currently available in your location."\n',
        "utf8"
      )
      assert.equal(
        mgr._readRecentRefusalFromCliLog("acc_geo_fail"),
        "Your current account is not eligible for Antigravity, because it is not currently available in your location."
      )

      // Cancel login must stop & dispose the temporary per-account hub so no orphan process remains
      await mgr.cancelLogin("acc_geo_fail")
      assert.equal(mgr.managers.has("acc_geo_fail"), false)
      assert.equal(mgr.knownAccounts.has("acc_geo_fail"), false)
    } finally {
      await mgr.stopAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("12. Hybrid PKCE OAuth passthrough: hasSignedInHub avoids spawning orphan hubs and allows direct PKCE OAuth coexistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-hybrid-"))
    const mockMarket = createMockMarketplaceFetch([
      { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
    ])
    const mgr = new AntigravityAccountManager({
      dataDir: dir,
      accountMode: "per_account_hub",
      fetchImpl: mockMarket.fetchImpl,
    })
    try {
      // Unknown PKCE-managed account must return false immediately without spawning any agy --hub
      const pkceSignedIn = await mgr.hasSignedInHub("acc_pkce_direct_1")
      assert.equal(pkceSignedIn, false)
      assert.equal(mgr.managers.has("acc_pkce_direct_1"), false)

      // Hub-authenticated account returns true
      await mgr.startLogin("acc_hub_1")
      const sub = await mgr.submitAuthCode("hub_user_1", "acc_hub_1")
      assert.equal(sub.ok, true)
      assert.equal(await mgr.hasSignedInHub("acc_hub_1"), true)
    } finally {
      await mgr.stopAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("13. Reversible same-length local geo-gate binary patch (ineligible -> inexigible, https_proxy -> AG_LS_PROXY) isolates from host binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-binpatch-"))
    const hostDir = join(dir, "host-bin")
    const isoDir = join(dir, "isolated-bin")
    mkdirSync(hostDir, { recursive: true })
    mkdirSync(isoDir, { recursive: true })

    try {
      const exeName = process.platform === "win32" ? "agy.exe" : "agy"
      const hostBin = join(hostDir, exeName)
      const originalPayload = Buffer.from(
        "HEADER\0ineligible\0ineligible_tiers\0ineligibleTiers\0https_proxy\0HTTPS_PROXY\0FOOTER",
        "ascii"
      )
      writeFileSync(hostBin, originalPayload)

      // 1) Refuses to patch outside allowedRootDir (defense in depth!)
      assert.throws(
        () => patchAntigravityBinary(hostBin, { allowedRootDir: isoDir }),
        /Refusing to patch binary outside/
      )

      // 2) syncIsolatedAgyBinaryPatch copies host binary into isolated dir and patches ONLY isolated copy
      const synced = syncIsolatedAgyBinaryPatch({
        isolatedBinDir: isoDir,
        hostBinDir: hostDir,
        enabled: true,
      })
      assert.equal(synced.status, "patched")
      assert.equal(synced.eligibilityReplaced, 3)
      assert.equal(synced.proxyVarReplaced, 1)
      assert.equal(synced.inspection.eligibilityPatched, true)
      assert.equal(synced.inspection.proxyVarPatched, true)

      // Host binary remains 100% untouched byte-for-byte!
      assert.deepEqual(readFileSync(hostBin), originalPayload)

      // Patched isolated binary preserves exact byte length and renames literals
      const patchedBuf = readFileSync(synced.binPath)
      assert.equal(patchedBuf.length, originalPayload.length)
      assert.equal(
        patchedBuf.toString("ascii"),
        "HEADER\0inexigible\0inexigible_tiers\0inexigibleTiers\0AG_LS_PROXY\0HTTPS_PROXY\0FOOTER"
      )

      // 3) Idempotent second call reports already_patched
      const second = patchAntigravityBinary(synced.binPath, { allowedRootDir: isoDir })
      assert.equal(second.status, "already_patched")

      // 4) Unpatch restores original bytes 100% identically
      const reverted = unpatchAntigravityBinary(synced.binPath, { allowedRootDir: isoDir })
      assert.equal(reverted.status, "restored")
      assert.deepEqual(readFileSync(synced.binPath), originalPayload)
      assert.equal(inspectBinaryPatchStatus(synced.binPath).eligibilityPatched, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("14. Reversible extension.js local eligibility patch & byte-exact backup restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-extjs-"))
    const extDir = join(dir, "unpacked", "extension")
    const distDir = join(extDir, "dist")
    mkdirSync(distDir, { recursive: true })
    try {
      const extPath = join(distDir, "extension.js")
      const original =
        'function run(){const t=await foo.UserStatus.getUserStatus();if(!t)return[];const n=(0,bar.parse)(t,baz),{email:e,name:u}=n;return""===e?[]:[e];}'
      writeFileSync(extPath, original, "utf8")

      const patched = syncExtensionJsGeoPatch({
        extensionDir: extDir,
        allowedRootDir: dir,
        enabled: true,
      })
      assert.equal(patched.status, "patched")
      assert.equal(patched.mutated, true)
      const afterText = readFileSync(extPath, "utf8")
      assert.ok(afterText.includes("/*[AG_EXT_PATCHED]*/"))
      assert.ok(afterText.includes('antigravity-user'))

      // Idempotent second call
      const second = syncExtensionJsGeoPatch({
        extensionDir: extDir,
        allowedRootDir: dir,
        enabled: true,
      })
      assert.equal(second.status, "already_patched")
      assert.equal(second.mutated, false)

      // Disabling restores exact original bytes from pristine backup
      const restored = syncExtensionJsGeoPatch({
        extensionDir: extDir,
        allowedRootDir: dir,
        enabled: false,
      })
      assert.equal(restored.status, "restored")
      assert.equal(readFileSync(extPath, "utf8"), original)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("15. Auto-restarts agy --hub when unpatched binary is downloaded on first boot and supports reapplyGeoPatch()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lg-ag-reapply-"))
    const dataDir = join(dir, "plugin-data")
    const seedDir = join(dir, "seed-ext")
    mkdirSync(seedDir, { recursive: true })

    try {
      const exeName = process.platform === "win32" ? "agy.exe" : "agy"
      // Mock extension that simulates official google.google-antigravity downloading `agy` into
      // `$HOME/.gemini/bin/agy` on first activation and recording whether the binary was patched at boot!
      const bootLogPath = join(dir, "boot-log.json")
      writeFileSync(
        join(seedDir, "package.json"),
        JSON.stringify({ name: "google-antigravity", version: "1.14.0", main: "./extension.js" })
      )
      writeFileSync(
        join(seedDir, "extension.js"),
        `const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
let server = null;
module.exports = {
  async activate() {
    const binDir = path.join(process.env.HOME, ".gemini", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const agyPath = path.join(binDir, ${JSON.stringify(exeName)});
    if (!fs.existsSync(agyPath)) {
      fs.writeFileSync(agyPath, Buffer.from("BIN\\0ineligible\\0https_proxy\\0END", "ascii"));
    }
    const content = fs.readFileSync(agyPath, "ascii");
    const log = fs.existsSync(${JSON.stringify(bootLogPath)})
      ? JSON.parse(fs.readFileSync(${JSON.stringify(bootLogPath)}, "utf8"))
      : [];
    log.push({ patched: content.includes("inexigible") && !content.includes("ineligible") });
    fs.writeFileSync(${JSON.stringify(bootLogPath)}, JSON.stringify(log));
    server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/healthz") return res.end(JSON.stringify({ ok: true }));
      return res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { csrfToken: "tok_test", port: server.address().port };
  },
  async deactivate() {
    if (server) {
      await new Promise((r) => server.close(() => r()));
      server = null;
    }
  },
};
`
      )

      const mgr = new AntigravityAccountManager({
        dataDir,
        accountMode: "per_account_hub",
        patchLocalGeoGate: true,
        hostBinDir: null,
        seedDir,
        fetchImpl: async () => {
          throw new Error("offline")
        },
      })
      try {
        await mgr.ensureActiveHub("acc_test")
        const boots = JSON.parse(readFileSync(bootLogPath, "utf8"))
        // Boot 1 downloaded unpatched binary -> plugin immediately patched it and restarted -> Boot 2 ran PATCHED!
        assert.equal(boots.length, 2)
        assert.equal(boots[0].patched, false)
        assert.equal(boots[1].patched, true)
        assert.equal(mgr.getGeoPatchStatus().runningHubPatched, true)

        // Simulate Google overwriting `agy` on disk with an unpatched update -> reapplyGeoPatch detects & restarts!
        const isoAgy = join(dataDir, "shared-gemini-bin", exeName)
        writeFileSync(isoAgy, Buffer.from("UPD\0ineligible\0https_proxy\0END", "ascii"))
        const reapplied = await mgr.reapplyGeoPatch("acc_test")
        assert.equal(reapplied.patchedNow, true)
        assert.equal(reapplied.restarted, true)
        assert.equal(reapplied.runningHubPatched, true)
        const bootsAfter = JSON.parse(readFileSync(bootLogPath, "utf8"))
        assert.equal(bootsAfter.length, 3)
        assert.equal(bootsAfter[2].patched, true)
      } finally {
        await mgr.stopAll()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("16. SmartDnsConnectProxy intercepts gate hosts via substituted IPv4 (chaining upstream proxy) and injects loopback AG_LS_PROXY", async () => {
    const { SmartDnsConnectProxy } = await import("../server/lib/smart-dns-proxy.mjs")
    const httpMod = await import("node:http")
    const netMod = await import("node:net")

    // Fake upstream HTTP CONNECT proxy that records every CONNECT target and echoes a banner
    const seenTargets = []
    const upstreamServer = netMod.createServer((sock) => {
      let buf = Buffer.alloc(0)
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const idx = buf.indexOf("\r\n\r\n")
        if (idx === -1) return
        const firstLine = buf.subarray(0, idx).toString("latin1").split("\r\n")[0] || ""
        const target = firstLine.split(" ")[1] || ""
        seenTargets.push(target)
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\nHELLO_TUNNEL")
        sock.end()
      })
    })
    await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r))
    const upstreamPort = upstreamServer.address().port

    const smartProxy = new SmartDnsConnectProxy({
      upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
      resolveGateIp: async (host) => (host === "daily-cloudcode-pa.googleapis.com" ? "31.58.216.201" : null),
    })

    try {
      const proxyUrl = await smartProxy.start()
      const proxyPort = Number(new URL(proxyUrl).port)
      assert.ok(proxyPort > 0)

      const connectAndRead = (target) =>
        new Promise((resolve, reject) => {
          const req = httpMod.request({
            host: "127.0.0.1",
            port: proxyPort,
            method: "CONNECT",
            path: target,
          })
          req.on("connect", (res, sock, head) => {
            assert.equal(res.statusCode, 200)
            const chunks = [head]
            sock.on("data", (c) => chunks.push(c))
            sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
          })
          req.on("error", reject)
          req.end()
        })

      // 1) Gate host MUST be rewritten to substituted Smart-DNS IPv4 over upstream proxy (zero MITM)
      const gateOut = await connectAndRead("daily-cloudcode-pa.googleapis.com:443")
      assert.equal(gateOut, "HELLO_TUNNEL")
      assert.equal(seenTargets[0], "31.58.216.201:443")

      // 2) Non-gate host (OAuth) MUST pass through untouched
      const authOut = await connectAndRead("oauth2.googleapis.com:443")
      assert.equal(authOut, "HELLO_TUNNEL")
      assert.equal(seenTargets[1], "oauth2.googleapis.com:443")

      // 3) AntigravityAccountManager with enableSmartDnsProxy injects loopback AG_LS_PROXY while preserving HTTPS_PROXY
      const dir = mkdtempSync(join(tmpdir(), "lg-ag-smartdns-mgr-"))
      const mockMarket = createMockMarketplaceFetch([
        { version: "1.14.0", vsixBuf: makeMockAntigravityVsix("1.14.0", "ok") },
      ])
      const mgr = new AntigravityAccountManager({
        dataDir: dir,
        accountMode: "per_account_hub",
        patchLocalGeoGate: true,
        enableSmartDnsProxy: true,
        smartDnsResolveOverride: async () => "31.58.216.201",
        fetchImpl: mockMarket.fetchImpl,
      })
      try {
        await mgr.ensureActiveHub("acc_smart", { proxyUrl: `http://127.0.0.1:${upstreamPort}` })
        const spawned = mgr.managers.get("acc_smart")
        assert.ok(spawned)
        assert.equal(spawned.envOverrides.HTTPS_PROXY, `http://127.0.0.1:${upstreamPort}`)
        assert.ok(spawned.envOverrides.AG_LS_PROXY.startsWith("http://127.0.0.1:"))
        assert.notEqual(spawned.envOverrides.AG_LS_PROXY, `http://127.0.0.1:${upstreamPort}`)
      } finally {
        await mgr.stopAll()
        rmSync(dir, { recursive: true, force: true })
      }
    } finally {
      await smartProxy.close()
      await new Promise((r) => upstreamServer.close(() => r()))
    }
  })
})
