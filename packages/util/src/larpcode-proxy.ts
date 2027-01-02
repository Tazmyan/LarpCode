// User-configured custom proxy transport for LarpCode's explicit `proxy` mode.
//
// Bun/Electron fetch only carries HTTP(S) proxies, so this module exposes a
// loopback HTTP proxy bridge that forwards CONNECT (and plain HTTP) tunnels to
// a user-supplied HTTP(S) or SOCKS5 upstream. When `chainVia` is set (the
// local WARP HTTP proxy), the bridge first tunnels to the upstream proxy
// through WARP so the pool proxy never sees the real client IP and WARP never
// sees the final destination. Proxy credentials are only ever sent to the
// user-configured upstream proxy, never to WARP.

import { createServer, connect, isIP, type Server, type Socket } from "node:net"
import { connect as tlsConnect, type TLSSocket } from "node:tls"

export type ParsedProxy = {
  readonly protocol: "http:" | "https:" | "socks5:" | "socks5h:"
  readonly host: string
  readonly port: number
  readonly username?: string
  readonly password?: string
  readonly href: string
}

export type ProxyBridge = {
  readonly url: string
  readonly port: number
  readonly upstream: string
  readonly chainVia?: string
  close(): Promise<void>
}

const bridges = new Map<string, ProxyBridge>()

export function parseProxyUrl(value: string): ParsedProxy | undefined {
  try {
    const url = new URL(value.trim())
    const protocol = url.protocol.toLowerCase() as ParsedProxy["protocol"]
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "socks5:" && protocol !== "socks5h:") return undefined
    if (!url.hostname) return undefined
    const port = url.port ? Number(url.port) : protocol === "http:" ? 80 : protocol === "https:" ? 443 : 1080
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
    return {
      protocol,
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port,
      ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
      href: url.href,
    }
  } catch {
    return undefined
  }
}

/** Safe label for logs/UI: host:port with credentials stripped. */
export function proxyLabel(value: string): string {
  const parsed = parseProxyUrl(value)
  return parsed ? `${parsed.host}:${parsed.port}` : "proxy"
}

type ProxySocket = Socket | TLSSocket

class SocketReader {
  buffer: Buffer = Buffer.alloc(0)
  ended = false
  error: Error | undefined
  private waiting: (() => void) | undefined

  constructor(readonly socket: ProxySocket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      this.wake()
    })
    socket.on("end", () => {
      this.ended = true
      this.wake()
    })
    socket.on("close", () => {
      this.ended = true
      this.wake()
    })
    socket.on("error", (error) => {
      this.error = error
      this.ended = true
      this.wake()
    })
  }

  private wake() {
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.()
  }

  private wait(timeoutMs: number): Promise<void> {
    if (this.buffer.length > 0 || this.ended || this.error) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = undefined
        reject(new Error("proxy handshake timed out"))
      }, timeoutMs)
      this.waiting = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  async readExact(length: number, timeoutMs = 15_000): Promise<Buffer> {
    while (this.buffer.length < length) {
      await this.wait(timeoutMs)
      if (this.error) throw this.error
      if (this.buffer.length < length && this.ended) throw new Error("proxy closed the connection during handshake")
    }
    const out = this.buffer.subarray(0, length)
    this.buffer = this.buffer.subarray(length)
    return out
  }

  async readUntil(delimiter: Buffer, maxBytes: number, timeoutMs = 15_000): Promise<Buffer> {
    while (true) {
      const index = this.buffer.indexOf(delimiter)
      if (index !== -1) {
        const out = this.buffer.subarray(0, index)
        this.buffer = this.buffer.subarray(index + delimiter.length)
        return out
      }
      if (this.buffer.length > maxBytes) throw new Error("proxy response header too large")
      await this.wait(timeoutMs)
      if (this.error) throw this.error
      if (this.ended) throw new Error("proxy closed the connection during handshake")
    }
  }

  take(): Buffer {
    const out = this.buffer
    this.buffer = Buffer.alloc(0)
    return out
  }
}

function basicAuth(username: string | undefined, password: string | undefined): string | undefined {
  if (!username && !password) return undefined
  return `Basic ${Buffer.from(`${username ?? ""}:${password ?? ""}`, "utf8").toString("base64")}`
}

function connectSocket(host: string, port: number, timeoutMs = 15_000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`timed out connecting to ${host}:${port}`))
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function parseHostPort(value: string): { host: string; port: number } | undefined {
  const trimmed = value.trim()
  const ipv6 = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed)
  if (ipv6) return { host: ipv6[1]!, port: Number(ipv6[2]) }
  const index = trimmed.lastIndexOf(":")
  if (index <= 0) return undefined
  const port = Number(trimmed.slice(index + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  return { host: trimmed.slice(0, index), port }
}

function socksAddress(host: string, port: number): Buffer | undefined {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  const portBytes = Buffer.from([(port >> 8) & 0xff, port & 0xff])
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number)
    if (parts.some((part) => part > 255)) return undefined
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(parts), portBytes])
  }
  if (host.includes(":")) {
    // IPv6 literal (no DNS lookup needed).
    const bytes = ipv6Bytes(host)
    if (!bytes) return undefined
    return Buffer.concat([Buffer.from([0x04]), bytes, portBytes])
  }
  const encoded = Buffer.from(host, "utf8")
  if (encoded.length > 255) return undefined
  return Buffer.concat([Buffer.from([0x03, encoded.length]), encoded, portBytes])
}

function ipv6Bytes(host: string): Buffer | undefined {
  try {
    const clean = host.replace(/^\[|\]$/g, "")
    const sections = clean.split("::")
    if (sections.length > 2) return undefined
    const head = sections[0] ? sections[0].split(":") : []
    const tail = sections.length === 2 && sections[1] ? sections[1].split(":") : []
    const missing = 8 - head.length - tail.length
    if (sections.length === 1 && head.length !== 8) return undefined
    if (missing < 0) return undefined
    const groups = [...head, ...Array(sections.length === 2 ? missing : 0).fill("0"), ...tail]
    if (groups.length !== 8) return undefined
    const out = Buffer.alloc(16)
    for (let i = 0; i < 8; i += 1) {
      const value = Number.parseInt(groups[i]!, 16)
      if (!Number.isFinite(value) || value < 0 || value > 0xffff) return undefined
      out.writeUInt16BE(value, i * 2)
    }
    return out
  } catch {
    return undefined
  }
}

async function connectSocks5(
  reader: SocketReader,
  proxy: ParsedProxy,
  target: { host: string; port: number },
  timeoutMs = 15_000,
): Promise<Buffer> {
  const hasCreds = Boolean(proxy.username || proxy.password)
  // Greeting: version 5, one method (no-auth or username/password).
  reader.socket.write(Buffer.from(hasCreds ? [0x05, 0x01, 0x02] : [0x05, 0x01, 0x00]))
  const greeting = await reader.readExact(2, timeoutMs)
  if (greeting[0] !== 0x05) throw new Error("invalid SOCKS5 greeting response")
  if (greeting[1] === 0x02) {
    const user = Buffer.from(proxy.username ?? "", "utf8")
    const pass = Buffer.from(proxy.password ?? "", "utf8")
    if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 credentials are too long")
    reader.socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
    const auth = await reader.readExact(2, timeoutMs)
    if (auth[0] !== 0x01 || auth[1] !== 0x00) throw new Error("SOCKS5 authentication failed")
  } else if (greeting[1] !== 0x00) {
    throw new Error("SOCKS5 proxy rejected the offered authentication method")
  }
  const address = socksAddress(target.host, target.port)
  if (!address) throw new Error("invalid SOCKS5 target address")
  reader.socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address]))
  const head = await reader.readExact(4, timeoutMs)
  if (head[0] !== 0x05) throw new Error("invalid SOCKS5 connect response")
  if (head[1] !== 0x00) throw new Error(`SOCKS5 connect failed (code ${head[1]})`)
  const atyp = head[3]
  if (atyp === 0x01) await reader.readExact(4 + 2, timeoutMs)
  else if (atyp === 0x04) await reader.readExact(16 + 2, timeoutMs)
  else if (atyp === 0x03) {
    const len = (await reader.readExact(1, timeoutMs))[0]!
    await reader.readExact(len + 2, timeoutMs)
  } else throw new Error("unknown SOCKS5 address type")
  return reader.take()
}

/**
 * Open a tunnel to `target` through the configured upstream proxy. When
 * `chainVia` is set, the connection to the upstream proxy itself goes through
 * that local HTTP proxy (WARP). Returns the raw upstream socket/reader and any
 * bytes already buffered after the proxy handshake.
 */
function wrapTls(socket: Socket, host: string, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tlsConnect({
      socket,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: true,
    })
    const timer = setTimeout(() => {
      tlsSocket.destroy()
      reject(new Error(`timed out negotiating TLS with ${host}`))
    }, timeoutMs)
    tlsSocket.once("secureConnect", () => {
      clearTimeout(timer)
      resolve(tlsSocket)
    })
    tlsSocket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function connectTlsSocket(host: string, port: number, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: true,
    })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`timed out connecting to ${host}:${port}`))
    }, timeoutMs)
    socket.once("secureConnect", () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function openThroughProxy(
  upstream: ParsedProxy,
  target: { host: string; port: number },
  chainVia: ParsedProxy | undefined,
  timeoutMs = 15_000,
): Promise<{ socket: ProxySocket; reader: SocketReader; rest: Buffer }> {
  let socket: ProxySocket
  let reader: SocketReader
  if (chainVia) {
    let base: Socket = await connectSocket(chainVia.host, chainVia.port, timeoutMs)
    if (chainVia.protocol === "https:") base = await wrapTls(base, chainVia.host, timeoutMs)
    socket = base
    reader = new SocketReader(socket)
    const authorization = basicAuth(chainVia.username, chainVia.password)
    const authority = `${upstream.host.includes(":") ? `[${upstream.host}]` : upstream.host}:${upstream.port}`
    socket.write(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ""}\r\n`,
    )
    const head = (await reader.readUntil(Buffer.from("\r\n\r\n"), 32 * 1024, timeoutMs)).toString("latin1")
    const status = Number(/\s(\d{3})\s/.exec(head.split("\r\n")[0] ?? "")?.[1] ?? 0)
    if (status < 200 || status >= 300) {
      socket.destroy()
      throw new Error(`WARP proxy chain refused the proxy tunnel (HTTP ${status || "?"})`)
    }
    // The tunnel to the upstream proxy is now open. If that proxy speaks TLS,
    // negotiate it end-to-end through the WARP tunnel before its handshake.
    if (upstream.protocol === "https:") {
      if (reader.buffer.length > 0) {
        socket.destroy()
        throw new Error("unexpected data from WARP proxy chain during TLS upgrade")
      }
      socket = await wrapTls(base, upstream.host, timeoutMs)
      reader = new SocketReader(socket)
    }
  } else {
    socket =
      upstream.protocol === "https:"
        ? await connectTlsSocket(upstream.host, upstream.port, timeoutMs)
        : await connectSocket(upstream.host, upstream.port, timeoutMs)
    reader = new SocketReader(socket)
  }

  try {
    if (upstream.protocol === "socks5:" || upstream.protocol === "socks5h:") {
      const rest = await connectSocks5(reader, upstream, target, timeoutMs)
      return { socket, reader, rest }
    }
    const authority = `${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`
    const authorization = basicAuth(upstream.username, upstream.password)
    socket.write(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ""}\r\n`,
    )
    const head = (await reader.readUntil(Buffer.from("\r\n\r\n"), 32 * 1024, timeoutMs)).toString("latin1")
    const status = Number(/\s(\d{3})\s/.exec(head.split("\r\n")[0] ?? "")?.[1] ?? 0)
    if (status < 200 || status >= 300) {
      socket.destroy()
      throw new Error(`upstream proxy refused CONNECT (HTTP ${status || "?"})`)
    }
    return { socket, reader, rest: reader.take() }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

type ClientHead = { head: string; rest: Buffer }

function readClientHead(socket: Socket): Promise<ClientHead | undefined> {
  return new Promise((resolve) => {
    let buffer: Buffer = Buffer.alloc(0)
    let settled = false
    const finish = (value: ClientHead | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener("data", onData)
      socket.removeListener("end", onEnd)
      socket.removeListener("error", onEnd)
      socket.removeListener("close", onEnd)
      if (value) socket.pause()
      resolve(value)
    }
    const onData = (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      const crlf = buffer.indexOf("\r\n\r\n")
      if (crlf !== -1) {
        finish({ head: buffer.subarray(0, crlf).toString("latin1"), rest: buffer.subarray(crlf + 4) })
        return
      }
      if (buffer.length > 64 * 1024) {
        socket.destroy()
        finish(undefined)
      }
    }
    const onEnd = () => finish(undefined)
    const timer = setTimeout(() => {
      socket.destroy()
      finish(undefined)
    }, 15_000)
    socket.on("data", onData)
    socket.once("end", onEnd)
    socket.once("error", onEnd)
    socket.once("close", onEnd)
  })
}

function parseConnectTarget(value: string): { host: string; port: number } | undefined {
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    if (end === -1 || value[end + 1] !== ":") return undefined
    const port = Number(value.slice(end + 2))
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
    return { host: value.slice(1, end), port }
  }
  return parseHostPort(value)
}

function parseAbsoluteTarget(value: string): { host: string; port: number; path: string } | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== "http:") return undefined
    const port = url.port ? Number(url.port) : 80
    return { host: url.hostname.replace(/^\[|\]$/g, ""), port, path: `${url.pathname || "/"}${url.search}` }
  } catch {
    return undefined
  }
}

async function handleClient(client: Socket, upstream: ParsedProxy, chainVia: ParsedProxy | undefined): Promise<void> {
  const request = await readClientHead(client)
  if (!request) {
    client.destroy()
    return
  }
  const lines = request.head.split(/\r?\n/)
  const first = (lines[0] ?? "").trim().split(/\s+/)
  const method = first[0] ?? ""
  const target = first[1] ?? ""
  if (method !== "CONNECT" && method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE" && method !== "PATCH" && method !== "HEAD" && method !== "OPTIONS") {
    client.end("HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\n\r\n")
    return
  }

  const isConnect = method === "CONNECT"
  let destination: { host: string; port: number } | undefined
  let rewrittenHead: string | undefined
  if (isConnect) {
    destination = parseConnectTarget(target)
  } else {
    const absolute = parseAbsoluteTarget(target)
    if (!absolute) {
      // Origin-form request sent directly to our loopback proxy is unusable.
      client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
      return
    }
    destination = { host: absolute.host, port: absolute.port }
    // Origin servers expect origin-form; rewrite the request line.
    lines[0] = `${method} ${absolute.path} HTTP/1.1`
    rewrittenHead = lines.join("\r\n")
  }
  if (!destination) {
    client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
    return
  }

  let opened: { socket: Socket; reader: SocketReader; rest: Buffer }
  try {
    opened = await openThroughProxy(upstream, destination, chainVia)
  } catch {
    try {
      client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
    } catch {
      /* client already gone */
    }
    client.destroy()
    return
  }
  const { socket: serverSocket, reader: serverReader, rest: serverRest } = opened
  const cleanup = () => {
    client.destroy()
    serverSocket.destroy()
  }
  client.once("error", cleanup)
  serverSocket.once("error", cleanup)
  client.once("close", () => serverSocket.destroy())
  serverSocket.once("close", () => client.destroy())

  if (isConnect) {
    try {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    } catch {
      cleanup()
      return
    }
    if (serverRest.length > 0) client.write(serverRest)
    if (request.rest.length > 0) serverSocket.write(request.rest)
    client.pipe(serverSocket)
    serverSocket.pipe(client)
    return
  }

  // Plain HTTP forwarded as an origin-form request. For SOCKS upstreams the
  // tunnel already points at the destination; for HTTP upstreams the tunnel
  // also points at the destination (we issued CONNECT), so origin-form is
  // always right.
  const head = Buffer.from(`${rewrittenHead ?? request.head}\r\n\r\n`, "latin1")
  serverSocket.write(head)
  if (request.rest.length > 0) serverSocket.write(request.rest)
  if (serverRest.length > 0) client.write(serverRest)
  client.pipe(serverSocket)
  serverSocket.pipe(client)
  void serverReader
}

export async function startProxyBridge(options: {
  readonly owner: string
  readonly upstream: string
  readonly chainVia?: string
}): Promise<ProxyBridge> {
  const upstream = parseProxyUrl(options.upstream)
  if (!upstream) throw new Error("Invalid custom proxy URL")
  const chainVia = options.chainVia ? parseProxyUrl(options.chainVia) : undefined
  if (options.chainVia && !chainVia) throw new Error("Invalid WARP chain proxy URL")
  if (chainVia && (chainVia.protocol !== "http:" && chainVia.protocol !== "https:")) {
    throw new Error("WARP chain endpoint must be an HTTP proxy URL")
  }

  const streams = new Set<Socket>()
  const server = createServer((client) => {
    streams.add(client)
    client.once("close", () => streams.delete(client))
    void handleClient(client, upstream, chainVia)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Could not bind the custom proxy bridge")
  }
  const port = address.port
  const bridge: ProxyBridge = {
    url: `http://127.0.0.1:${port}`,
    port,
    upstream: upstream.href,
    ...(options.chainVia ? { chainVia: options.chainVia } : {}),
    close() {
      for (const stream of [...streams]) {
        try {
          stream.destroy()
        } catch {
          /* ignore */
        }
      }
      streams.clear()
      if (bridges.get(options.owner) === bridge) bridges.delete(options.owner)
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
  server.on("error", () => {
    for (const stream of [...streams]) {
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
    }
    streams.clear()
  })
  server.unref?.()
  bridges.set(options.owner, bridge)
  return bridge
}

export async function closeProxyBridge(owner: string): Promise<void> {
  const bridge = bridges.get(owner)
  if (!bridge) return
  bridges.delete(owner)
  await bridge.close()
}

export function activeProxyBridge(owner: string): ProxyBridge | undefined {
  return bridges.get(owner)
}

export type { Server }
