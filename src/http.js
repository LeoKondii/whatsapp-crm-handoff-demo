import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export const BODY_LIMIT = 16 * 1024

export class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
  }
}

export async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new HttpError(413, 'body_too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function parseJson(bytes) {
  try {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { source, value: JSON.parse(source) }
  } catch {
    throw new HttpError(400, 'invalid_json')
  }
}

export function requireJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'expected_json')
  }
}

export function createJsonServer(handler, { socketTimeoutMs = 15_000 } = {}) {
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const reply = (status, body, headers = {}) => {
      if (res.destroyed) return
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
      res.end(JSON.stringify(body))
    }
    try {
      await handler(req, reply)
    } catch (error) {
      req.resume()
      if (!(error instanceof HttpError)) {
        reply(500, { error: 'internal_error' })
        return
      }
      const headers = error.status === 413 ? { connection: 'close' } : {}
      reply(error.status, { error: error.message }, headers)
    }
  })
  server.setTimeout(socketTimeoutMs, (socket) => socket.destroy())
  return server
}

export function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve('http://127.0.0.1:' + server.address().port)
    })
  })
}

export function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}

export function envInteger(name, fallback, min, max) {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max)
  }
  return value
}

export function isMain(meta) {
  return meta.main ?? (Boolean(process.argv[1]) && meta.url === pathToFileURL(process.argv[1]).href)
}
