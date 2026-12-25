import http from "node:http"
import { gunzipSync } from "node:zlib"

const UNARY_MODEL_RPC = "/exa.language_server_pb.LanguageServerService/GetModelResponse"
const STREAM_MODEL_RPC = "/exa.language_server_pb.LanguageServerService/StreamModelResponse"
const CASCADE_MODEL_CONFIG_RPC = "/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData"
const USER_STATUS_RPC = "/exa.language_server_pb.LanguageServerService/GetUserStatus"
const AUTH_STATUS_RPC = "/exa.language_server_pb.LanguageServerService/GetAuthStatus"

const MODEL_ENUM_CACHE_TTL_MS = 5 * 60 * 1000
const AUTH_VALID_CACHE_TTL_MS = 30_000
const modelCatalogCache = new Map() // hubUrl -> { fetchedAt, byKey: Map<string, string>, availableLabels: string[] }
const authValidCache = new Map() // hubUrl -> { checkedAt }

const UNAUTHENTICATED_MESSAGE =
  "Аккаунт не авторизован внутри официального плагина Antigravity (agy --hub). Удалите старый аккаунт и войдите заново через «Аккаунты → Добавить → Google Antigravity»."

async function ensureHubAuthenticated(hub) {
  const cached = authValidCache.get(hub.hubUrl)
  if (cached && Date.now() - cached.checkedAt < AUTH_VALID_CACHE_TTL_MS) {
    return true
  }
  try {
    const res = await callHubJsonRpc(hub, AUTH_STATUS_RPC, {}, 6_000)
    if (res.status >= 200 && res.status < 300 && res.json) {
      if (res.json?.authResult?.hasValidAuth === true) {
        authValidCache.set(hub.hubUrl, { checkedAt: Date.now() })
        return true
      }
      if (res.json?.authResult && res.json.authResult.hasValidAuth === false) {
        authValidCache.delete(hub.hubUrl)
        return false
      }
    }
  } catch {
    // fallback to attempting the RPC directly
  }
  return true
}

const STATIC_MODEL_ENUM_FALLBACKS = new Map([
  ["gemini-2.5-pro", "MODEL_GOOGLE_GEMINI_2_5_PRO"],
  ["gemini-2.5-flash", "MODEL_GOOGLE_GEMINI_2_5_FLASH"],
  ["gemini-2.5-flash-thinking", "MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING"],
  ["gemini-2.5-flash-lite", "MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE"],
  ["claude-sonnet-4", "MODEL_CLAUDE_4_SONNET"],
  ["claude-4-sonnet", "MODEL_CLAUDE_4_SONNET"],
  ["claude-opus-4", "MODEL_CLAUDE_4_OPUS"],
  ["claude-4-opus", "MODEL_CLAUDE_4_OPUS"],
  ["claude-sonnet-4-5", "MODEL_CLAUDE_4_5_SONNET"],
  ["claude-4-5-sonnet", "MODEL_CLAUDE_4_5_SONNET"],
  ["claude-haiku-4-5", "MODEL_CLAUDE_4_5_HAIKU"],
  ["gpt-oss-120b", "MODEL_OPENAI_GPT_OSS_120B_MEDIUM"],
  ["gpt-oss-120b-medium", "MODEL_OPENAI_GPT_OSS_120B_MEDIUM"],
])

function normalizeModelLookupKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^antigravity\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function splitModelEffortSuffix(rawModel) {
  const clean = String(rawModel || "").trim().replace(/^antigravity\//i, "")
  const m = /^(.*?)-(minimal|extra-low|low|medium|high|xhigh|max)$/i.exec(clean)
  if (!m) {
    return { baseModel: clean, effortLevel: undefined }
  }
  const suffix = m[2].toLowerCase()
  const levelMap = {
    minimal: "GET_MODEL_RESPONSE_THINKING_LEVEL_MINIMAL",
    "extra-low": "GET_MODEL_RESPONSE_THINKING_LEVEL_MINIMAL",
    low: "GET_MODEL_RESPONSE_THINKING_LEVEL_LOW",
    medium: "GET_MODEL_RESPONSE_THINKING_LEVEL_MEDIUM",
    high: "GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH",
    xhigh: "GET_MODEL_RESPONSE_THINKING_LEVEL_XHIGH",
    max: "GET_MODEL_RESPONSE_THINKING_LEVEL_XHIGH",
  }
  return { baseModel: m[1], effortLevel: levelMap[suffix] }
}

function callHubJsonRpc(hub, rpcPath, body = {}, timeoutMs = 10_000) {
  const payload = Buffer.from(JSON.stringify(body), "utf8")
  const target = new URL(rpcPath, hub.hubUrl)
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      target,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": hub.csrfToken,
          "Content-Length": String(payload.byteLength),
        },
      },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolvePromise({ status: res.statusCode || 502, text, json })
        })
      }
    )
    req.on("timeout", () => req.destroy(new Error(`${rpcPath} timeout`)))
    req.on("error", rejectPromise)
    req.end(payload)
  })
}

async function fetchHubModelCatalog(hub) {
  const byKey = new Map()
  const availableLabels = []

  const indexConfigs = (configs) => {
    if (!Array.isArray(configs)) return
    for (const cfg of configs) {
      if (!cfg || typeof cfg !== "object") continue
      const enumVal = cfg.modelOrAlias?.model || cfg.model
      if (typeof enumVal !== "string" || !enumVal.startsWith("MODEL_")) continue
      const candidates = [
        cfg.modelId,
        cfg.label,
        enumVal,
        splitModelEffortSuffix(cfg.modelId || "").baseModel,
        splitModelEffortSuffix(cfg.label || "").baseModel,
      ]
      for (const c of candidates) {
        const norm = normalizeModelLookupKey(c)
        if (norm && !byKey.has(norm)) byKey.set(norm, enumVal)
        const exact = String(c || "").trim().toLowerCase()
        if (exact && !byKey.has(exact)) byKey.set(exact, enumVal)
      }
      if (cfg.label || cfg.modelId) {
        availableLabels.push(cfg.modelId ? `${cfg.modelId} (${enumVal})` : `${cfg.label} (${enumVal})`)
      }
    }
  }

  try {
    const cfgRes = await callHubJsonRpc(hub, CASCADE_MODEL_CONFIG_RPC, {}, 8_000)
    if (cfgRes.status >= 200 && cfgRes.status < 300 && cfgRes.json) {
      indexConfigs(cfgRes.json.clientModelConfigs)
      indexConfigs(cfgRes.json.battleModeModelConfigs)
    }
  } catch {
    // fallback to GetUserStatus below
  }

  if (byKey.size === 0) {
    try {
      const userRes = await callHubJsonRpc(hub, USER_STATUS_RPC, {}, 8_000)
      const data = userRes.json?.userStatus?.cascadeModelConfigData
      if (data) {
        indexConfigs(data.clientModelConfigs)
        indexConfigs(data.battleModeModelConfigs)
      }
    } catch {
      // ignore
    }
  }

  const entry = { fetchedAt: Date.now(), byKey, availableLabels }
  if (byKey.size > 0) {
    modelCatalogCache.set(hub.hubUrl, entry)
  }
  return entry
}

/**
 * Resolves a Lessgravity API model ID (e.g. `"gemini-4-neon"`, `"gemini-4-neon-high"`, `"Gemini 4 Neon"`)
 * into the exact `.exa.codeium_common_pb.Model` protobuf enum value expected by `agy --hub`'s
 * `GetModelResponseRequest.model` (such as `"MODEL_PLACEHOLDER_M..."`).
 */
export async function resolveAgyModelEnum(hub, requestedModel) {
  const clean = String(requestedModel || "").trim()
  if (!clean) return { modelEnum: undefined, effortLevel: undefined }

  const { baseModel, effortLevel } = splitModelEffortSuffix(clean)
  if (/^MODEL_[A-Z0-9_]+$/.test(clean)) {
    return { modelEnum: clean, effortLevel }
  }

  const lookupIn = (byKey) => {
    const tries = [
      clean.toLowerCase(),
      normalizeModelLookupKey(clean),
      baseModel.toLowerCase(),
      normalizeModelLookupKey(baseModel),
    ]
    for (const key of tries) {
      if (key && byKey.has(key)) return byKey.get(key)
    }
    return null
  }

  const cached = modelCatalogCache.get(hub.hubUrl)
  if (cached && Date.now() - cached.fetchedAt < MODEL_ENUM_CACHE_TTL_MS) {
    const hit = lookupIn(cached.byKey)
    if (hit) return { modelEnum: hit, effortLevel }
  }

  const fresh = await fetchHubModelCatalog(hub)
  const freshHit = lookupIn(fresh.byKey)
  if (freshHit) {
    return { modelEnum: freshHit, effortLevel }
  }

  const staticHit =
    STATIC_MODEL_ENUM_FALLBACKS.get(normalizeModelLookupKey(clean)) ||
    STATIC_MODEL_ENUM_FALLBACKS.get(normalizeModelLookupKey(baseModel))
  if (staticHit) {
    return { modelEnum: staticHit, effortLevel }
  }

  // If the hub returned a real catalog and didn't include this model, leave raw string only when
  // catalog was empty (e.g., synthetic mock hubs); otherwise report clear model mismatch.
  if (fresh.byKey.size > 0) {
    return {
      modelEnum: null,
      effortLevel,
      error: `Модель «${clean}» не найдена в каталоге agy --hub (доступно: ${fresh.availableLabels.slice(0, 8).join(", ")})`,
    }
  }
  return { modelEnum: clean, effortLevel }
}

/**
 * Encodes a JSON object into a ConnectRPC server-streaming frame (`application/connect+json`):
 * [flags: 1 byte (0x00 = data)] [length: 4 bytes uint32 BE] [UTF-8 JSON payload].
 */
export function encodeConnectFrame(obj, flags = 0x00) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8")
  const header = Buffer.alloc(5)
  header.writeUInt8(flags, 0)
  header.writeUInt32BE(payload.byteLength, 1)
  return Buffer.concat([header, payload])
}

/**
 * Incremental decoder for ConnectRPC 5-byte length-prefixed frames (`application/connect+json`).
 * Supports normal data frames (flags=0x00), gzip-compressed frames (flags & 0x01),
 * and Connect EndStreamResponse frames (flags & 0x02).
 */
export function createConnectFrameDecoder(onFrame) {
  let buf = Buffer.alloc(0)
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk])
      while (buf.length >= 5) {
        const flags = buf.readUInt8(0)
        const len = buf.readUInt32BE(1)
        if (buf.length < 5 + len) break
        let payload = buf.subarray(5, 5 + len)
        buf = buf.subarray(5 + len)
        if (flags & 0x01) {
          payload = gunzipSync(payload)
        }
        let json = null
        try {
          json = payload.length > 0 ? JSON.parse(payload.toString("utf8")) : {}
        } catch {
          json = null
        }
        onFrame({ flags, isEndStream: Boolean(flags & 0x02), data: json })
      }
    },
  }
}

function mapThinkingBudgetToLevel(budget) {
  if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) {
    return undefined
  }
  if (budget <= 1500) return "GET_MODEL_RESPONSE_THINKING_LEVEL_MINIMAL"
  if (budget <= 5000) return "GET_MODEL_RESPONSE_THINKING_LEVEL_LOW"
  if (budget <= 14000) return "GET_MODEL_RESPONSE_THINKING_LEVEL_MEDIUM"
  if (budget <= 26000) return "GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH"
  return "GET_MODEL_RESPONSE_THINKING_LEVEL_XHIGH"
}

/**
 * Translates Lessgravity's Gemini/Antigravity payload (`{ model, project, request }`)
 * into `agy --hub`'s official `exa.language_server_pb.GetModelResponseRequest`.
 */
export function geminiPayloadToAgyModelRequest(rawBody) {
  const envelope = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody || {}
  const inner = envelope.request && typeof envelope.request === "object" ? envelope.request : envelope
  const model = String(envelope.model || inner.model || "").trim()

  // Extract systemPrompt from systemInstruction.parts[].text
  const systemParts = []
  const sysPartsRaw = inner.systemInstruction?.parts
  if (Array.isArray(sysPartsRaw)) {
    for (const p of sysPartsRaw) {
      if (typeof p?.text === "string" && p.text.trim()) systemParts.push(p.text)
    }
  }
  const systemPrompt = systemParts.join("\n\n")

  // Translate conversation contents -> GetModelResponseMessage[]
  const messages = []
  let lastUserText = ""
  const contents = Array.isArray(inner.contents) ? inner.contents : []
  for (const turn of contents) {
    const rawRole = String(turn?.role || "user").toLowerCase()
    const parts = Array.isArray(turn?.parts) ? turn.parts : []

    const textChunks = []
    const thinkingChunks = []
    const mediaItems = []
    let thinkingSignature = ""
    const toolCalls = []
    const toolResponses = []

    for (const p of parts) {
      if (!p || typeof p !== "object") continue
      const sig = p.thoughtSignature || p.thought_signature
      if (typeof sig === "string" && sig) thinkingSignature = sig

      if (p.thought && typeof p.text === "string") {
        thinkingChunks.push(p.text)
      } else if (typeof p.thought === "string" && p.thought) {
        thinkingChunks.push(p.thought)
      } else if (typeof p.text === "string") {
        textChunks.push(p.text)
      }

      if (p.inlineData && typeof p.inlineData === "object" && typeof p.inlineData.data === "string") {
        mediaItems.push({
          mimeType: String(p.inlineData.mimeType || p.inlineData.mime_type || "application/octet-stream"),
          inlineData: p.inlineData.data,
        })
      }

      if (p.functionCall && typeof p.functionCall === "object") {
        toolCalls.push({
          id: String(p.functionCall.id || `call_${messages.length}_${toolCalls.length}`),
          name: String(p.functionCall.name || ""),
          argumentsJson: JSON.stringify(p.functionCall.args ?? {}),
          ...(sig ? { thinkingSignature: String(sig) } : {}),
        })
      }

      if (p.functionResponse && typeof p.functionResponse === "object") {
        const respVal = p.functionResponse.response
        toolResponses.push({
          role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL",
          toolCallId: String(p.functionResponse.id || p.functionResponse.name || `call_${messages.length}_${toolResponses.length}`),
          text: typeof respVal === "string" ? respVal : JSON.stringify(respVal ?? {}),
          toolResultIsError: Boolean(respVal && typeof respVal === "object" && respVal.error),
        })
      }
    }

    if (toolResponses.length > 0) {
      for (const tr of toolResponses) messages.push(tr)
      if (textChunks.length === 0 && toolCalls.length === 0 && mediaItems.length === 0) continue
    }

    const text = textChunks.join("")
    const thinking = thinkingChunks.join("")
    const mappedRole =
      rawRole === "model" || rawRole === "assistant"
        ? "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL"
        : "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER"

    if (mappedRole === "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER" && text) {
      lastUserText = text
    }

    const msgObj = { role: mappedRole }
    if (text) msgObj.text = text
    if (mediaItems.length > 0) msgObj.media = mediaItems
    if (thinking) msgObj.thinking = thinking
    if (thinkingSignature) msgObj.thinkingSignature = thinkingSignature
    if (toolCalls.length > 0) msgObj.toolCalls = toolCalls
    messages.push(msgObj)
  }

  // Translate tool declarations -> GetModelResponseTool[]
  const tools = []
  if (Array.isArray(inner.tools)) {
    for (const group of inner.tools) {
      const decls = Array.isArray(group?.functionDeclarations) ? group.functionDeclarations : []
      for (const d of decls) {
        if (!d?.name) continue
        tools.push({
          name: String(d.name),
          description: String(d.description || ""),
          jsonSchemaString: JSON.stringify(d.parameters || { type: "object", properties: {} }),
        })
      }
    }
  }

  const { effortLevel } = splitModelEffortSuffix(model)
  const thinkingLevel = mapThinkingBudgetToLevel(inner.generationConfig?.thinkingConfig?.thinkingBudget) || effortLevel

  // Live agy --hub rejects requests combining `messages` with top-level `prompt` or `media`
  // (`invalid_argument: messages cannot be combined with prompt or media`).
  const reqObj = {
    ...(model ? { model } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(messages.length > 0 ? { messages } : lastUserText ? { prompt: lastUserText } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  }

  return { agyRequest: reqObj, hasTools: tools.length > 0, requestedModel: model }
}

/**
 * Translates `agy --hub` unary `GetModelResponseResponse` into standard Gemini JSON
 * expected by Lessgravity's `adapters.ts`.
 */
export function agyUnaryResponseToGeminiJson(agyRes) {
  const parts = []
  const thinkingSig = typeof agyRes?.thinkingSignature === "string" ? agyRes.thinkingSignature : undefined

  if (typeof agyRes?.thinking === "string" && agyRes.thinking) {
    parts.push({
      thought: true,
      text: agyRes.thinking,
      ...(thinkingSig ? { thoughtSignature: thinkingSig } : {}),
    })
  }
  if (typeof agyRes?.response === "string" && agyRes.response) {
    parts.push({ text: agyRes.response })
  }
  if (Array.isArray(agyRes?.toolCalls)) {
    for (const tc of agyRes.toolCalls) {
      let args = {}
      if (typeof tc?.argumentsJson === "string" && tc.argumentsJson.trim()) {
        try {
          args = JSON.parse(tc.argumentsJson)
        } catch {
          args = { raw: tc.argumentsJson }
        }
      }
      const tcSig = tc?.thinkingSignature || thinkingSig
      parts.push({
        functionCall: {
          id: tc?.id || undefined,
          name: String(tc?.name || ""),
          args,
        },
        ...(tcSig ? { thoughtSignature: tcSig } : {}),
      })
    }
  }

  // Exact `.exa.codeium_common_pb.ModelUsageStats` fields from official `agy` binary:
  // inputTokens, outputTokens, thinkingOutputTokens, responseOutputTokens, cacheReadTokens, cacheWriteTokens
  const u = agyRes?.usage && typeof agyRes.usage === "object" ? agyRes.usage : {}
  const thoughtsTokens = Number(u.thinkingOutputTokens ?? u.thinkingTokens ?? u.thoughtsTokenCount ?? 0)
  const responseOut = Number(u.responseOutputTokens ?? u.outputTokens ?? u.completionTokens ?? u.output_tokens ?? 0)
  const usageMetadata = {
    promptTokenCount: Number(u.inputTokens ?? u.promptTokens ?? u.input_tokens ?? 0),
    candidatesTokenCount: responseOut,
    cachedContentTokenCount: Number(u.cacheReadTokens ?? u.cachedTokens ?? u.cached_tokens ?? 0),
    thoughtsTokenCount: thoughtsTokens,
  }

  return {
    response: {
      candidates: [
        {
          content: { role: "model", parts },
          finishReason: agyRes?.stopReason || (Array.isArray(agyRes?.toolCalls) && agyRes.toolCalls.length > 0 ? "STOP" : "STOP"),
        },
      ],
      usageMetadata,
      ...(agyRes?.servedModel ? { modelVersion: agyRes.servedModel } : {}),
    },
  }
}

export function callAgyUnaryModel(hub, agyRequest, timeoutMs = 120_000) {
  const payload = Buffer.from(JSON.stringify(agyRequest), "utf8")
  const target = new URL(UNARY_MODEL_RPC, hub.hubUrl)

  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      target,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": hub.csrfToken,
          "Content-Length": String(payload.byteLength),
        },
      },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolvePromise({ status: res.statusCode || 502, text, json })
        })
      }
    )
    req.on("timeout", () => req.destroy(new Error("agy --hub GetModelResponse timeout")))
    req.on("error", rejectPromise)
    req.write(payload)
    req.end()
  })
}

function mapConnectErrorStatus(code) {
  switch (String(code || "").toLowerCase()) {
    case "unauthenticated":
      return 401
    case "permission_denied":
      return 403
    case "not_found":
      return 404
    case "resource_exhausted":
      return 429
    case "invalid_argument":
      return 400
    case "failed_precondition":
      return 412
    default:
      return 502
  }
}

/**
 * Streams `agy --hub` ConnectRPC `StreamModelResponse` (`application/connect+json`)
 * directly into standard Gemini SSE (`data: {"response":{"candidates":[...]}}\n\n`)
 * consumed by Lessgravity's `adapters.ts`.
 */
export function pipeAgyStreamToGeminiSse(hub, agyRequest, res, timeoutMs = 180_000) {
  const frameBuf = encodeConnectFrame(agyRequest, 0x00)
  const target = new URL(STREAM_MODEL_RPC, hub.hubUrl)

  return new Promise((resolvePromise) => {
    let headersSent = false
    const writeSse = (obj) => {
      if (!headersSent) {
        headersSent = true
        try {
          res.socket?.setNoDelay?.(true)
        } catch {
          // ignore
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
        res.flushHeaders?.()
      }
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    }

    const upstream = http.request(
      target,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/connect+json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": hub.csrfToken,
          "Content-Length": String(frameBuf.byteLength),
        },
      },
      (upRes) => {
        const status = upRes.statusCode || 502
        if (status < 200 || status >= 300) {
          const errChunks = []
          upRes.on("data", (c) => errChunks.push(c))
          upRes.on("end", () => {
            if (!headersSent) {
              res.writeHead(status, { "Content-Type": "application/json" })
              res.end(Buffer.concat(errChunks))
            } else {
              res.end()
            }
            resolvePromise()
          })
          return
        }

        const decoder = createConnectFrameDecoder(({ isEndStream, data }) => {
          if (isEndStream) {
            if (data?.error && !headersSent) {
              const httpStatus = mapConnectErrorStatus(data.error.code)
              headersSent = true
              res.writeHead(httpStatus, { "Content-Type": "application/json" })
              res.end(JSON.stringify({ error: data.error }))
            }
            return
          }
          if (!data || typeof data !== "object") return
          const parts = []
          if (typeof data.deltaThinking === "string" && data.deltaThinking) {
            parts.push({ thought: true, text: data.deltaThinking })
          }
          if (typeof data.deltaText === "string" && data.deltaText) {
            parts.push({ text: data.deltaText })
          }
          if (parts.length > 0) {
            writeSse({
              response: {
                candidates: [{ content: { role: "model", parts } }],
              },
            })
          }
        })

        upRes.on("data", (chunk) => decoder.push(chunk))
        upRes.on("end", () => {
          if (!res.writableEnded) {
            if (!headersSent) {
              writeSse({ response: { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] } })
            }
            res.end()
          }
          resolvePromise()
        })
      }
    )

    upstream.on("timeout", () => {
      upstream.destroy(new Error("agy --hub StreamModelResponse timeout"))
    })
    upstream.on("error", (err) => {
      if (!headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: err.message } }))
      } else if (!res.writableEnded) {
        res.end()
      }
      resolvePromise()
    })

    upstream.write(frameBuf)
    upstream.end()
  })
}

/**
 * Loopback-only HTTP bridge (`127.0.0.1:0`) accepting Lessgravity `adapters.ts` requests
 * and executing 100% of model traffic through the unmodified official `agy --hub`.
 */
export async function startHubBridgeServer({ bridgeToken, resolveHub }) {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.headers["x-plugin-bridge-token"] !== bridgeToken) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "Invalid plugin bridge token" } }))
        return
      }

      const chunks = []
      for await (const c of req) chunks.push(c)
      const rawBody = Buffer.concat(chunks).toString("utf8")

      const accountId = typeof req.headers["x-antigravity-account-id"] === "string"
        ? req.headers["x-antigravity-account-id"].trim()
        : undefined
      const proxyUrl = typeof req.headers["x-antigravity-proxy-url"] === "string"
        ? req.headers["x-antigravity-proxy-url"].trim()
        : undefined
      const hub = await resolveHub(accountId, { proxyUrl })
      if (!hub?.hubUrl || !hub?.csrfToken) {
        res.writeHead(503, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "Antigravity agy --hub is not running" } }))
        return
      }

      // Check native auth state BEFORE hitting GetModelResponse so unsigned legacy accounts return
      // a crystal-clear HTTP 401 instead of opaque `MODEL_UNSPECIFIED` / HTTP 502!
      const signedIn = await ensureHubAuthenticated(hub)
      if (!signedIn) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: UNAUTHENTICATED_MESSAGE } }))
        return
      }

      const isStream = String(req.url || "").includes("streamGenerateContent")
      const { agyRequest, hasTools, requestedModel } = geminiPayloadToAgyModelRequest(rawBody)

      // Translate API model ID (e.g. "gemini-4-neon") into exact `.exa.codeium_common_pb.Model` enum via agy --hub
      if (requestedModel) {
        const resolved = await resolveAgyModelEnum(hub, requestedModel)
        if (resolved.error) {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: resolved.error } }))
          return
        }
        if (resolved.modelEnum) {
          agyRequest.model = resolved.modelEnum
        }
        if (!agyRequest.thinkingLevel && resolved.effortLevel) {
          agyRequest.thinkingLevel = resolved.effortLevel
        }
      }

      // StreamModelResponseResponse only carries deltaText/deltaThinking (no toolCalls/usage),
      // so tool-calling turns use GetModelResponse and emit full Gemini JSON or SSE intact.
      if (isStream && !hasTools) {
        await pipeAgyStreamToGeminiSse(hub, agyRequest, res)
        return
      }

      const unary = await callAgyUnaryModel(hub, agyRequest)
      if (unary.status < 200 || unary.status >= 300 || !unary.json) {
        const errCode = String(unary.json?.code || "").toLowerCase()
        const errMsg = String(unary.json?.message || unary.text || "")
        const isNotLoggedIn =
          errCode === "unauthenticated" ||
          /not logged into antigravity|no_token|unauthenticated/i.test(errMsg)
        const httpStatus = isNotLoggedIn ? 401 : errCode ? mapConnectErrorStatus(errCode) : unary.status || 502
        if (httpStatus === 401) {
          authValidCache.delete(hub.hubUrl)
        }
        const bodyOut =
          httpStatus === 401
            ? JSON.stringify({ error: { message: UNAUTHENTICATED_MESSAGE } })
            : unary.text || JSON.stringify({ error: { message: "agy --hub error" } })
        res.writeHead(httpStatus, { "Content-Type": "application/json" })
        res.end(bodyOut)
        return
      }

      const geminiJson = agyUnaryResponseToGeminiJson(unary.json)
      if (isStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
        res.write(`data: ${JSON.stringify(geminiJson)}\n\n`)
        res.end()
        return
      }

      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(geminiJson))
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }))
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise))
  const port = server.address().port
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  }
}
