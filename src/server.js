import { createHash, randomUUID } from 'node:crypto'
import { CrmError, createCrmClient } from './crmClient.js'
import { createJsonServer, envInteger, HttpError, isMain, listen, readBody, requireJson } from './http.js'
import { classifyWithDeadline, localTriageProvider } from './triage.js'
import { hasValidSignature, maskPhone, parseWebhookPayload } from './webhook.js'

// Allow up to 5 seconds for triage and 58 seconds for both CRM operations.
const WEBHOOK_IDLE_TIMEOUT_MS = 70_000

export function createWebhookServer({
  secret, crm, triageProvider = localTriageProvider, triageTimeoutMs = 1000,
  logger = (record) => console.log(JSON.stringify(record))
}) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('WEBHOOK_SECRET is required')
  if (!Number.isInteger(triageTimeoutMs) || triageTimeoutMs < 1 || triageTimeoutMs > 5000) {
    throw new RangeError('TRIAGE_TIMEOUT_MS must be an integer between 1 and 5000')
  }
  // shortcut: instance-local state, use durable shared storage before restart or multi-worker delivery.
  const deliveries = new Map()
  const handoffs = []

  function log(correlationId, event, fields = {}) {
    logger({ timestamp: new Date().toISOString(), correlationId, event, ...fields })
  }

  async function processMessage(message, writeLog, correlationId) {
    let decision
    function enqueue(reason, details = {}) {
      const handoff = {
        handoffId: randomUUID(), correlationId, queuedAt: new Date().toISOString(),
        reason, decision: decision ?? null, message, ...details
      }
      handoffs.push(handoff)
      writeLog('handoff_queued', { handoffId: handoff.handoffId, reason, ...details })
      return { outcome: 'handoff', reason, handoffId: handoff.handoffId }
    }

    try {
      decision = await classifyWithDeadline(triageProvider, Object.freeze(message), triageTimeoutMs)
    } catch {
      return enqueue('triage_unavailable')
    }
    writeLog('triage_completed', decision)
    if (decision.urgency === 'emergency') return enqueue('emergency')

    try {
      await crm.upsertContact(message, writeLog)
      await crm.createTicket(message, decision, writeLog)
    } catch (error) {
      if (!(error instanceof CrmError)) throw error
      return enqueue('crm_unavailable', {
        operation: error.operation, failure: error.reason, attempts: error.attempts
      })
    }
    writeLog('routed_to_crm')
    return { outcome: 'crm' }
  }

  const server = createJsonServer(async (req, reply) => {
    const correlationId = randomUUID()
    let writeLog = (event, fields) => log(correlationId, event, fields)
    try {
      if (req.url !== '/webhook') throw new HttpError(404, 'not_found')
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      requireJson(req)
      const bytes = await readBody(req)
      if (!hasValidSignature(bytes, req.headersDistinct['x-hub-signature-256'], secret)) {
        throw new HttpError(401, 'invalid_signature')
      }
      const message = parseWebhookPayload(bytes)
      writeLog = (event, fields) => log(correlationId, event, { phone: maskPhone(message.phone), ...fields })

      const fingerprint = createHash('sha256').update(JSON.stringify(message)).digest('hex')
      const existing = deliveries.get(message.messageId)
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new HttpError(409, 'message_id_conflict')
        const result = await existing.result
        writeLog('duplicate_delivery')
        return reply(200, { correlationId, ...result, duplicate: true })
      }

      writeLog('webhook_accepted')
      const result = processMessage(message, writeLog, correlationId)
      deliveries.set(message.messageId, { fingerprint, result })
      try {
        return reply(202, { correlationId, ...await result, duplicate: false })
      } catch (error) {
        deliveries.delete(message.messageId)
        throw error
      }
    } catch (error) {
      if (error instanceof HttpError) {
        writeLog('webhook_rejected', { reason: error.message, status: error.status })
        const headers = {}
        if (error.status === 413) headers.connection = 'close'
        if (error.status === 405) headers.allow = 'POST'
        req.resume()
        return reply(error.status, { correlationId, error: error.message }, headers)
      }
      writeLog('webhook_failed', { reason: 'internal_error' })
      return reply(500, { correlationId, error: 'internal_error' })
    }
  }, { socketTimeoutMs: WEBHOOK_IDLE_TIMEOUT_MS })

  return { server, getHandoffs: () => structuredClone(handoffs) }
}

if (isMain(import.meta)) {
  try {
    const crm = createCrmClient({
      baseUrl: process.env.CRM_BASE_URL ?? 'http://127.0.0.1:3001',
      timeoutMs: envInteger('CRM_TIMEOUT_MS', 500, 1, 5000),
      maxAttempts: envInteger('CRM_MAX_ATTEMPTS', 3, 1, 5),
      baseDelayMs: envInteger('CRM_BASE_DELAY_MS', 25, 1, 1000)
    })
    const { server } = createWebhookServer({
      secret: process.env.WEBHOOK_SECRET, crm,
      triageTimeoutMs: envInteger('TRIAGE_TIMEOUT_MS', 1000, 1, 5000)
    })
    const url = await listen(server, envInteger('WEBHOOK_PORT', 3000, 0, 65535))
    console.log(JSON.stringify({ event: 'webhook_listening', url }))
  } catch (error) {
    console.error('Webhook startup failed:', error.message)
    process.exitCode = 1
  }
}
