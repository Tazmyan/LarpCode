import { describe, expect, test } from "bun:test"
import { createServer as createHttpServer } from "node:http"
import { connect, createServer as createTcpServer } from "node:net"
import { startProxyBridge } from "../src/larpcode-proxy.js"

async function listen(server: { listen(port: number, host: string, cb: () => void): void; address(): unknown }): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as { port: number }
  return address.port
}

function requestThroughBridge(port: number, targetUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port })
    let out = ""
    socket.on("connect", () => {
      socket.write(`GET ${targetUrl} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
    })
    socket.on("data", (chunk) => {
      out += chunk.toString("utf8")
    })
    socket.on("end", () => resolve(out))
    socket.on("error", reject)
    socket.setTimeout(5000, () => {
      socket.destroy()
      reject(new Error("bridge request timed out"))
    })
  })
}

describe("custom proxy bridge", () => {
  test("forwards plain HTTP through a user HTTP proxy", async () => {
    const target = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("hello-through-proxy")
    })
    const targetPort = await listen(target)

    let seenConnect = ""
    const proxy = createTcpServer((client) => {
      let buffer = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf("\r\n\r\n")
        if (end === -1) return
        client.removeListener("data", onData)
        const head = buffer.subarray(0, end).toString("latin1")
        const rest = buffer.subarray(end + 4)
        const [method, targetHostPort] = (head.split("\r\n")[0] ?? "").split(/\s+/)
        if (method !== "CONNECT" || !targetHostPort) {
          client.end("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
          return
        }
        seenConnect = targetHostPort
        const index = targetHostPort.lastIndexOf(":")
        const upstream = connect({ host: targetHostPort.slice(0, index), port: Number(targetHostPort.slice(index + 1)) })
        upstream.on("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
          if (rest.length > 0) upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        upstream.on("error", () => client.destroy())
      }
      client.on("data", onData)
    })
    const proxyPort = await listen(proxy)

    const bridge = await startProxyBridge({
      owner: `test-${Date.now()}`,
      upstream: `http://127.0.0.1:${proxyPort}`,
    })
    try {
      const response = await requestThroughBridge(bridge.port, `http://127.0.0.1:${targetPort}/hello`)
      expect(seenConnect).toBe(`127.0.0.1:${targetPort}`)
      expect(response).toContain("HTTP/1.1 200")
      expect(response).toContain("hello-through-proxy")
    } finally {
      await bridge.close()
      proxy.close()
      target.close()
    }
  })
})
