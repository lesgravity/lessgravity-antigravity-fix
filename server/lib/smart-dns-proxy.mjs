import http from "node:http"
import http2 from "node:http2"
import net from "node:net"
import tls from "node:tls"

/**
 * Zero-dependency, zero-MITM loopback HTTP CONNECT proxy for patched `agy --hub` (`AG_LS_PROXY`).
 *
 * Mirrors confeden/Antigravity's `proxy.rs` architecture:
 *  - Intercepts ONLY Google Cloud Code gate hosts (`daily-cloudcode-pa.googleapis.com`,
 *    `cloudcode-pa.googleapis.com`, `aicode.googleapis.com`) and resolves substituted IPv4s
 *    via `dns.dns-ai.ru` DoH (rejecting passthrough Google `/16` prefixes).
 *  - Splices raw TCP bytes directly to `<substitutedIp>:443` (or through an optional upstream
 *    HTTP/SOCKS5 proxy when configured). TLS stays 100% end-to-end with Google — zero MITM.
 *  - Passes all other hosts (`oauth2.googleapis.com`, `accounts.google.com`, etc.) untouched
 *    through the upstream proxy or direct TCP.
 */

export const GATE_HOSTS = new Set([
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
])

const DNS_AI_HOST = "dns.dns-ai.ru"
const DNS_AI_PATH = "/dns-query"
const GEOHIDE_DOH_HOST = "dns.geohide.ru"
const GEOHIDE_DOH_PATH = "/dns-query"
const MALW_DOH_HOST = "dns.malw.link"
const MALW_DOH_PATH = "/dns-query"
const DNS_AI_ENDPOINTS_URL = "https://github.com/confeden/DNS-AI/raw/refs/heads/main/endpoints.json"
const DNS_AI_BUILTIN_V4 = ["45.15.184.29", "46.29.165.153"]
const CACHE_TTL_MS = 10 * 60 * 1000
const WARM_REFRESH_MS = 10 * 60 * 1000

const GOOGLE_REF_BLOCKS_16 = new Set([
  (142 << 8) | 250,
  (142 << 8) | 251,
  (172 << 8) | 217,
  (172 << 8) | 253,
  (173 << 8) | 194,
  (216 << 8) | 58,
  (216 << 8) | 239,
  (74 << 8) | 125,
  (72 << 8) | 14,
  (64 << 8) | 233,
  (66 << 8) | 102,
  (66 << 8) | 249,
  (209 << 8) | 85,
  (108 << 8) | 177,
  (192 << 8) | 178,
])

function isPublicIpv4(ip) {
  if (net.isIP(ip) !== 4) return false
  const p = ip.split(".").map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = p
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (ip === "8.6.112.0" || ip === "8.47.69.0") return false
  return true
}

function isGoogleAuthoritativeIpv4(ip) {
  if (net.isIP(ip) !== 4) return false
  const p = ip.split(".").map(Number)
  return GOOGLE_REF_BLOCKS_16.has(((p[0] & 0xff) << 8) | (p[1] & 0xff))
}

export function buildDnsWireQuery(domain, txId = 0x4242) {
  const clean = String(domain || "").trim().replace(/\.+$/, "").toLowerCase()
  const parts = []
  for (const label of clean.split(".")) {
    const b = Buffer.from(label, "ascii")
    if (b.length === 0 || b.length > 63) throw new Error(`Invalid DNS label in ${domain}`)
    parts.push(Buffer.from([b.length]), b)
  }
  parts.push(Buffer.from([0]))
  const header = Buffer.alloc(12)
  header.writeUInt16BE(txId & 0xffff, 0)
  header.writeUInt16BE(0x0100, 2)
  header.writeUInt16BE(1, 4)
  const tail = Buffer.alloc(4)
  tail.writeUInt16BE(1, 0) // A
  tail.writeUInt16BE(1, 2) // IN
  return Buffer.concat([header, ...parts, tail])
}

export function parseDnsWireARecords(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return []
  if ((buf.readUInt16BE(2) & 0x0f) !== 0) return []
  const qd = buf.readUInt16BE(4)
  const an = buf.readUInt16BE(6)
  const skipName = (pos) => {
    let i = pos
    let jumps = 0
    while (i < buf.length && jumps < 32) {
      const len = buf[i]
      if (len === 0) return i + 1
      if ((len & 0xc0) === 0xc0) return i + 2
      i += 1 + len
      jumps++
    }
    return buf.length + 1
  }
  let offset = 12
  for (let i = 0; i < qd; i++) {
    offset = skipName(offset) + 4
    if (offset > buf.length) return []
  }
  const ips = []
  for (let i = 0; i < an && offset < buf.length; i++) {
    offset = skipName(offset)
    if (offset + 10 > buf.length) break
    const rtype = buf.readUInt16BE(offset)
    const rclass = buf.readUInt16BE(offset + 2)
    const rdlen = buf.readUInt16BE(offset + 8)
    offset += 10
    if (offset + rdlen > buf.length) break
    if (rtype === 1 && rclass === 1 && rdlen === 4) {
      const ip = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`
      if (!ips.includes(ip)) ips.push(ip)
    }
    offset += rdlen
  }
  return ips
}

function queryDohH2(resolverHost, resolverIpOrHost, dohPath, domain, timeoutMs = 2200) {
  return new Promise((resolve, reject) => {
    const wire = buildDnsWireQuery(domain, Math.floor(Math.random() * 0xfffe) + 1)
    const b64 = wire.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    let settled = false
    const client = http2.connect(`https://${resolverHost}`, {
      createConnection: () =>
        tls.connect({
          host: resolverIpOrHost,
          port: 443,
          servername: resolverHost,
          ALPNProtocols: ["h2"],
        }),
    })
    const finish = (err, ips) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        client.destroy()
      } catch {
        // ignore
      }
      if (err) reject(err)
      else resolve(ips || [])
    }
    const timer = setTimeout(() => finish(new Error(`DoH timeout ${resolverIpOrHost}`)), timeoutMs)
    client.once("error", (err) => finish(err))
    const req = client.request({
      ":method": "GET",
      ":path": `${dohPath}?dns=${b64}`,
      accept: "application/dns-message",
    })
    const chunks = []
    let status = 0
    req.on("response", (h) => {
      status = Number(h[":status"] || 0)
    })
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      if (status < 200 || status >= 300) return finish(new Error(`DoH HTTP ${status}`))
      finish(null, parseDnsWireARecords(Buffer.concat(chunks)))
    })
    req.once("error", (err) => finish(err))
    req.end()
  })
}

function openDirectTcp(host, port, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let settled = false
    const sock = net.connect({ host, port })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      sock.destroy()
      reject(new Error(`TCP connect timeout ${host}:${port}`))
    }, timeoutMs)
    sock.once("connect", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.setNoDelay(true)
      resolve({ socket: sock, initialData: Buffer.alloc(0) })
    })
    sock.once("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      reject(err)
    })
  })
}

function openViaHttpProxy(proxyUrl, targetHost, targetPort, timeoutMs = 7000) {
  const parsed = new URL(proxyUrl)
  const useTls = parsed.protocol === "https:"
  const pHost = parsed.hostname
  const pPort = Number(parsed.port) || (useTls ? 443 : 80)
  const user = parsed.username ? decodeURIComponent(parsed.username) : ""
  const pass = parsed.password ? decodeURIComponent(parsed.password) : ""

  return new Promise((resolve, reject) => {
    let settled = false
    const sock = useTls
      ? tls.connect({ host: pHost, port: pPort, servername: pHost })
      : net.connect({ host: pHost, port: pPort })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      sock.destroy()
      reject(new Error(`Upstream CONNECT timeout ${targetHost}:${targetPort}`))
    }, timeoutMs)
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      reject(err)
    }
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf("\r\n\r\n")
      if (idx === -1) {
        if (buf.length > 16384) fail(new Error("CONNECT header overflow"))
        return
      }
      sock.removeListener("data", onData)
      sock.removeListener("error", fail)
      sock.removeListener("close", onClose)
      clearTimeout(timer)
      const statusLine = buf.subarray(0, idx).toString("latin1").split("\r\n")[0] || ""
      const m = /^HTTP\/\d+\.\d+\s+(\d{3})/i.exec(statusLine)
      const code = m ? Number(m[1]) : 0
      if (code < 200 || code >= 300) {
        settled = true
        sock.destroy()
        return reject(new Error(`Upstream CONNECT failed: ${statusLine}`))
      }
      settled = true
      sock.setNoDelay(true)
      resolve({ socket: sock, initialData: buf.subarray(idx + 4) })
    }
    const onClose = () => fail(new Error("Upstream proxy closed before CONNECT completed"))
    sock.on("data", onData)
    sock.once("error", fail)
    sock.once("close", onClose)
    const send = () => {
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        "Proxy-Connection: keep-alive",
      ]
      if (user || pass) {
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`)
      }
      lines.push("", "")
      sock.write(lines.join("\r\n"))
    }
    if (useTls) sock.once("secureConnect", send)
    else sock.once("connect", send)
  })
}

export class SmartDnsConnectProxy {
  constructor(options = {}) {
    this.upstreamProxyUrl = String(options.upstreamProxyUrl || "").trim()
    this.resolveGateIpOverride = typeof options.resolveGateIp === "function" ? options.resolveGateIp : null
    this.dnsAiAddrs = [...DNS_AI_BUILTIN_V4]
    this.gateCache = new Map() // host -> { ip, expiresAt }
    this.refusedIps = new Map() // ip -> untilMs
    this.nextFeedRefreshAt = 0
    this.warmTimer = null
    this.server = null
    this.port = 0
    this.proxyUrl = ""
  }

  async warmGateHosts() {
    void this._refreshDnsAiAddrs()
    await Promise.allSettled(Array.from(GATE_HOSTS, (host) => this.resolveGateIp(host).catch(() => null)))
  }

  invalidateCache(refusedIp = null) {
    if (refusedIp) {
      this.refusedIps.set(refusedIp, Date.now() + 15 * 60 * 1000)
    }
    this.gateCache.clear()
  }

  async _refreshDnsAiAddrs() {
    const now = Date.now()
    if (now < this.nextFeedRefreshAt) return
    this.nextFeedRefreshAt = now + 6 * 60 * 60 * 1000
    try {
      const res = await fetch(DNS_AI_ENDPOINTS_URL, { signal: AbortSignal.timeout(4000) })
      if (!res.ok) return
      const json = await res.json()
      if (json?.v === 1 && Array.isArray(json.v4)) {
        const clean = json.v4.map((s) => String(s).trim()).filter(isPublicIpv4)
        if (clean.length > 0) {
          this.dnsAiAddrs = Array.from(new Set([...clean, ...this.dnsAiAddrs])).slice(0, 8)
        }
      }
    } catch {
      this.nextFeedRefreshAt = now + 10 * 60 * 1000
    }
  }

  async resolveGateIp(hostname) {
    const hostLower = String(hostname || "").trim().toLowerCase()
    if (!GATE_HOSTS.has(hostLower)) return null

    if (this.resolveGateIpOverride) {
      return await this.resolveGateIpOverride(hostLower)
    }

    const now = Date.now()
    const cached = this.gateCache.get(hostLower)
    if (cached && cached.expiresAt > now) {
      const refusedUntil = this.refusedIps.get(cached.ip) || 0
      if (refusedUntil <= now) return cached.ip
    }

    void this._refreshDnsAiAddrs()
    const filterUsable = (ips) =>
      ips.filter((ip) => {
        if (!isPublicIpv4(ip) || isGoogleAuthoritativeIpv4(ip)) return false
        const refusedUntil = this.refusedIps.get(ip) || 0
        return refusedUntil <= Date.now()
      })

  const probeFirstLiveIp = async (ips) => {
    if (ips.length <= 1) return ips[0] || null
    try {
      return await Promise.any(
        ips.slice(0, 6).map(
          (ip) =>
            new Promise((resolve, reject) => {
              const sock = net.connect({ host: ip, port: 443 })
              const timer = setTimeout(() => {
                sock.destroy()
                reject(new Error("probe timeout"))
              }, 2000)
              sock.once("connect", () => {
                clearTimeout(timer)
                sock.destroy()
                resolve(ip)
              })
              sock.once("error", (e) => {
                clearTimeout(timer)
                sock.destroy()
                reject(e)
              })
            })
        )
      )
    } catch {
      return ips[0] || null
    }
  }

  try {
      // Race dns.dns-ai.ru, dns.geohide.ru, and dns.malw.link in parallel and pick the first reachable IPv4!
      const dnsAiPromise = Promise.any(
        this.dnsAiAddrs.slice(0, 3).map((ip) =>
          queryDohH2(DNS_AI_HOST, ip, DNS_AI_PATH, hostLower, 2200).then((ips) => {
            const ok = filterUsable(ips)
            if (ok.length === 0) throw new Error("No usable dns-ai.ru substituted IP")
            return ok
          })
        )
      )
      const geohidePromise = queryDohH2(GEOHIDE_DOH_HOST, GEOHIDE_DOH_HOST, GEOHIDE_DOH_PATH, hostLower, 2600).then(
        (ips) => {
          const ok = filterUsable(ips)
          if (ok.length === 0) throw new Error("No usable geohide.ru substituted IP")
          return ok
        }
      )
      const malwPromise = queryDohH2(MALW_DOH_HOST, MALW_DOH_HOST, MALW_DOH_PATH, hostLower, 2400).then((ips) => {
        const ok = filterUsable(ips)
        if (ok.length === 0) throw new Error("No usable malw.link substituted IP")
        return ok
      })
      const usable = await Promise.any([dnsAiPromise, geohidePromise, malwPromise])
      const liveIp = await probeFirstLiveIp(usable)
      if (liveIp) {
        this.gateCache.set(hostLower, { ip: liveIp, expiresAt: Date.now() + CACHE_TTL_MS })
        return liveIp
      }
    } catch {
      // fall back to upstream / direct
    }
    return null
  }

  async _dialTarget(host, port) {
    const hostLower = String(host || "").trim().toLowerCase()
    const isGate = port === 443 && GATE_HOSTS.has(hostLower)
    const upstreamIsHttp =
      this.upstreamProxyUrl.startsWith("http://") || this.upstreamProxyUrl.startsWith("https://")

    if (isGate) {
      const smartIp = await this.resolveGateIp(hostLower)
      if (smartIp) {
        if (upstreamIsHttp) {
          try {
            return await openViaHttpProxy(this.upstreamProxyUrl, smartIp, 443, 3500)
          } catch {
            // Proxy couldn't reach Smart-DNS IP -> fall through to direct Smart-DNS splice
          }
        }
        try {
          return await openDirectTcp(smartIp, 443, 4500)
        } catch {
          this.invalidateCache(smartIp)
        }
      }
    }

    if (upstreamIsHttp) {
      return await openViaHttpProxy(this.upstreamProxyUrl, host, port, 7000)
    }
    return await openDirectTcp(host, port, 7000)
  }

  async start() {
    if (this.server) return this.proxyUrl
    const server = http.createServer((_req, res) => {
      res.writeHead(405, { "Content-Type": "text/plain" })
      res.end("CONNECT tunnel only")
    })

    server.on("connect", (req, clientSocket, head) => {
      const raw = String(req.url || "")
      const lastColon = raw.lastIndexOf(":")
      const host = (lastColon > 0 ? raw.slice(0, lastColon) : raw).replace(/^\[|\]$/g, "").trim()
      const port = lastColon > 0 ? Number(raw.slice(lastColon + 1)) || 443 : 443
      if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
        try {
          clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n")
        } catch {
          // ignore
        }
        return
      }

      this._dialTarget(host, port)
        .then(({ socket: remoteSocket, initialData }) => {
          if (clientSocket.destroyed) {
            remoteSocket.destroy()
            return
          }
          clientSocket.setNoDelay(true)
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
          if (head && head.length > 0) remoteSocket.write(head)
          if (initialData && initialData.length > 0) clientSocket.write(initialData)
          remoteSocket.pipe(clientSocket)
          clientSocket.pipe(remoteSocket)
          const closeBoth = () => {
            if (!clientSocket.destroyed) clientSocket.destroy()
            if (!remoteSocket.destroyed) remoteSocket.destroy()
          }
          clientSocket.once("error", closeBoth)
          remoteSocket.once("error", closeBoth)
          clientSocket.once("close", closeBoth)
          remoteSocket.once("close", closeBoth)
        })
        .catch(() => {
          try {
            if (!clientSocket.destroyed) {
              clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
            }
          } catch {
            // ignore
          }
        })
    })

    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => resolve())
    })
    const addr = server.address()
    this.server = server
    this.port = typeof addr === "object" && addr ? addr.port : 0
    this.proxyUrl = `http://127.0.0.1:${this.port}`
    if (!this.resolveGateIpOverride) {
      void this.warmGateHosts()
      this.warmTimer = setInterval(() => {
        void this.warmGateHosts()
      }, WARM_REFRESH_MS)
      this.warmTimer.unref?.()
    }
    return this.proxyUrl
  }

  async close() {
    if (this.warmTimer) {
      clearInterval(this.warmTimer)
      this.warmTimer = null
    }
    const srv = this.server
    this.server = null
    this.port = 0
    this.proxyUrl = ""
    if (!srv) return
    await new Promise((resolve) => srv.close(() => resolve()))
  }
}
