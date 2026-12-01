import { createJsonServer, envInteger, isMain, listen, parseJson, readBody, requireJson } from './http.js'

const MODES = ['success', 'intermittent503', 'rateLimit', 'timeout', 'offline', 'badRequest']
const INTERMITTENT_FAILURE = { status: 503 }
const FAULTS = {
  rateLimit: { status: 429 },
  badRequest: { status: 400 }
}

export function createMockCrmServer({ mode = 'success', plan = {} } = {}) {
  if (!MODES.includes(mode)) throw new Error('Unknown mock CRM mode')
  const requests = []
  const contacts = new Map()
  const tickets = new Map()
  const accepted = new Map()
  const counts = { contact: 0, ticket: 0 }

  const server = createJsonServer(async (req, reply) => {
    const operation = req.url === '/contacts/upsert' ? 'contact' : req.url === '/tickets' ? 'ticket' : null
    if (!operation || req.method !== 'POST') return reply(404, { error: 'not_found' })
    requireJson(req)
    const bytes = await readBody(req)
    const { value: body } = parseJson(bytes)
    const key = req.headers['idempotency-key']
    if (!body || typeof body.phone !== 'string' || typeof key !== 'string') {
      return reply(400, { error: 'invalid_mock_request' })
    }

    const offset = counts[operation]++
    requests.push({ operation, key })
    const prior = accepted.get(key)
    if (prior) {
      if (prior.operation !== operation || !prior.bytes.equals(bytes)) {
        return reply(409, { error: 'idempotency_key_conflict' })
      }
      return reply(prior.status, { accepted: true })
    }

    const fault = plan[operation]?.[offset] ??
      (mode === 'intermittent503' && offset === 0 ? INTERMITTENT_FAILURE : FAULTS[mode])
    if (fault?.status) return reply(fault.status, { error: 'injected_failure' }, fault.headers)
    if (fault?.kind === 'offline' || mode === 'offline') {
      req.socket.destroy()
      return
    }
    if (fault?.kind === 'timeout' || mode === 'timeout') return

    const status = operation === 'contact' ? 200 : 201
    if (operation === 'contact') contacts.set(body.phone, body)
    else tickets.set(key, body)
    accepted.set(key, { status, operation, bytes })
    if (fault?.kind === 'afterCommitTimeout') return
    reply(status, { accepted: true })
  })

  return {
    server,
    snapshot: () => structuredClone({
      requests, contacts: [...contacts.values()], tickets: [...tickets.values()]
    })
  }
}

if (isMain(import.meta)) {
  try {
    const { server } = createMockCrmServer({ mode: process.env.MOCK_CRM_MODE ?? 'success' })
    const url = await listen(server, envInteger('MOCK_CRM_PORT', 3001, 0, 65535))
    console.log(JSON.stringify({ event: 'mock_crm_listening', url }))
  } catch (error) {
    console.error('Mock CRM startup failed:', error.message)
    process.exitCode = 1
  }
}
