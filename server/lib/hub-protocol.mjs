import http from "node:http"
import { gunzipSync } from "node:zlib"

const UNARY_MODEL_RPC = "/exa.language_server_pb.LanguageServerService/GetModelResponse"
const STREAM_MODEL_RPC = "/exa.language_server_pb.LanguageServerService/StreamModelResponse"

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
  if (budget <= 1500) return "THINKING_LEVEL_MINIMAL"
  if (budget <= 5000) return "THINKING_LEVEL_LOW"
  if (budget <= 14000) return "THINKING_LEVEL_MEDIUM"
  if (budget <= 26000) return "THINKING_LEVEL_HIGH"
  if (budget <= 30000) return "THINKING_LEVEL_XHIGH"
  return "THINKING_LEVEL_MAX"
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
          toolCallId: String(p.functionResponse.id || p.functionResponse.name || ""),
          text: typeof respVal === "string" ? respVal : JSON.stringify(respVal ?? {}),
          toolResultIsError: Boolean(respVal && typeof respVal === "object" && respVal.error),
        })
      }
    }

    if (toolResponses.length > 0) {
      for (const tr of toolResponses) messages.push(tr)
      if (textChunks.length === 0 && toolCalls.length === 0) continue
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

  const thinkingLevel = mapThinkingBudgetToLevel(inner.generationConfig?.thinkingConfig?.thinkingBudget)

  // TODO(verify): confirm against live authenticated agy --hub whether `model` accepts
  // string model IDs (e.g. "gemini-2.5-pro") or requires enum/placeholder IDs from ListAvailableModels.
  const reqObj = {
    ...(model ? { model } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(messages.length > 0 ? { messages } : {}),
    ...(lastUserText ? { prompt: lastUserText } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  }

  return { agyRequest: reqObj, hasTools: tools.length > 0 }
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

  // TODO(verify): verify exact field names inside `agyRes.usage` on live authenticated responses.
  const u = agyRes?.usage && typeof agyRes.usage === "object" ? agyRes.usage : {}
  const usageMetadata = {
    promptTokenCount: Number(u.inputTokens ?? u.promptTokens ?? u.input_tokens ?? 0),
    candidatesTokenCount: Number(u.outputTokens ?? u.completionTokens ?? u.output_tokens ?? 0),
    cachedContentTokenCount: Number(u.cachedTokens ?? u.cacheReadTokens ?? u.cached_tokens ?? 0),
    thoughtsTokenCount: Number(u.thinkingTokens ?? u.thoughtsTokenCount ?? 0),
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
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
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
      const hub = await resolveHub(accountId)
      if (!hub?.hubUrl || !hub?.csrfToken) {
        res.writeHead(503, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "Antigravity agy --hub is not running" } }))
        return
      }

      const isStream = String(req.url || "").includes("streamGenerateContent")
      const { agyRequest, hasTools } = geminiPayloadToAgyModelRequest(rawBody)

      // StreamModelResponseResponse only carries deltaText/deltaThinking (no toolCalls/usage),
      // so tool-calling turns use GetModelResponse and emit full Gemini JSON or SSE intact.
      if (isStream && !hasTools) {
        await pipeAgyStreamToGeminiSse(hub, agyRequest, res)
        return
      }

      const unary = await callAgyUnaryModel(hub, agyRequest)
      if (unary.status < 200 || unary.status >= 300 || !unary.json) {
        res.writeHead(unary.status || 502, { "Content-Type": "application/json" })
        res.end(unary.text || JSON.stringify({ error: { message: "agy --hub error" } }))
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
