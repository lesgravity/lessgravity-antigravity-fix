import http from "node:http"

/**
 * Minimal interception boundary between Lessgravity and the unmodified Antigravity plugin.
 *
 * Original `google.google-antigravity` does NOT call upstream cloud LLMs directly from `extension.js`;
 * instead, `extension.js` acquires and starts the official `agy --hub` process on
 * `http://127.0.0.1:<port>` authenticated with `x-codeium-csrf-token`, and every model/chat
 * request flows through that local hub boundary.
 *
 * This module forwards requests strictly to that unmodified loopback hub without altering
 * original logic or adding fabricated upstream headers.
 */
export function resolveSafeHubUrl(hubUrl, rawSubPath, query) {
  const base = new URL(hubUrl)
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(base.hostname.toLowerCase())) {
    throw new Error(`Refusing non-loopback hub URL: ${base.hostname}`)
  }

  const raw = String(rawSubPath || "/")
  // Reject protocol-relative (`//evil.com`), backslash, scheme, or credential overrides
  if (raw.startsWith("//") || raw.includes("\\") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new Error(`Unsafe hub path rejected: ${raw}`)
  }

  const normalized = raw.startsWith("/") ? raw : `/${raw}`
  const target = new URL(normalized, base.origin)
  if (target.origin !== base.origin) {
    throw new Error(`Hub path origin escape rejected: ${raw}`)
  }

  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) {
        target.searchParams.set(k, String(v))
      }
    }
  }
  return target
}

export function forwardToOriginalHub(active, request) {
  if (!active || !active.hubUrl || !active.csrfToken) {
    throw new Error("Original Antigravity hub is not active")
  }

  const targetUrl = resolveSafeHubUrl(active.hubUrl, request.path, request.query)
  const method = (request.method || "POST").toUpperCase()
  const rawBody =
    request.body === undefined || request.body === null
      ? null
      : typeof request.body === "string" || Buffer.isBuffer(request.body)
        ? Buffer.from(request.body)
        : Buffer.from(JSON.stringify(request.body), "utf8")

  const headers = {}
  for (const [k, v] of Object.entries(request.headers || {})) {
    const lower = k.toLowerCase()
    if (
      lower === "host" ||
      lower === "content-length" ||
      lower === "connection" ||
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "x-api-key"
    ) {
      continue
    }
    if (v !== undefined) headers[k] = String(v)
  }
  headers["x-codeium-csrf-token"] = active.csrfToken
  if (!headers["Connect-Protocol-Version"] && !headers["connect-protocol-version"]) {
    headers["Connect-Protocol-Version"] = "1"
  }
  if (rawBody && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = "application/json"
  }
  if (rawBody) {
    headers["Content-Length"] = String(rawBody.byteLength)
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      targetUrl,
      { method, headers, timeout: request.timeoutMs ?? 60_000 },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let parsed = text
          const ct = String(res.headers["content-type"] || "")
          if (ct.includes("application/json")) {
            try {
              parsed = JSON.parse(text)
            } catch {
              parsed = text
            }
          }
          resolvePromise({
            status: res.statusCode || 502,
            headers: { "content-type": ct || "application/json" },
            body: parsed,
          })
        })
      }
    )
    req.on("timeout", () => {
      req.destroy(new Error(`Antigravity hub request timeout: ${method} ${targetUrl.pathname}`))
    })
    req.on("error", rejectPromise)
    if (rawBody) req.write(rawBody)
    req.end()
  })
}
