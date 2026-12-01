import { setTimeout as sleep } from 'node:timers/promises'

const RETRYABLE = new Set([429, 502, 503, 504])

export class CrmError extends Error {
  constructor(operation, reason, attempts) {
    super('crm_request_failed')
    this.operation = operation
    this.reason = reason
    this.attempts = attempts
  }
}

export function createCrmClient({
  baseUrl, timeoutMs = 500, maxAttempts = 3, baseDelayMs = 25, maxDelayMs = 1000,
  random = Math.random, delay = sleep
}) {
  const base = new URL(baseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash) {
    throw new Error('CRM_BASE_URL must be an HTTP(S) origin without credentials')
  }
  for (const [name, value, min, max] of [
    ['timeoutMs', timeoutMs, 1, 5000], ['maxAttempts', maxAttempts, 1, 5],
    ['baseDelayMs', baseDelayMs, 1, 1000], ['maxDelayMs', maxDelayMs, 1, 1000]
  ]) {
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(name)
  }

  async function post(path, operation, body, messageId, log) {
    const url = new URL(path, base)
    const payload = JSON.stringify(body)

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const signal = AbortSignal.timeout(timeoutMs)
      let response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': operation + ':' + messageId },
          body: payload,
          redirect: 'manual',
          signal
        })
      } catch (error) {
        if (!signal.aborted && !(error instanceof TypeError)) throw error
      }

      // This CRM contract acknowledges writes through the status code alone.
      if (response?.body) void response.body.cancel().catch(() => {})
      if (response?.ok) {
        log('crm_succeeded', { operation, attempt, status: response.status })
        return
      }

      const reason = response ? 'http_' + response.status : signal.aborted ? 'timeout' : 'network'
      if (attempt === maxAttempts || (response && !RETRYABLE.has(response.status))) {
        log('crm_failed', { operation, attempt, reason })
        throw new CrmError(operation, reason, attempt)
      }

      const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      const delayMs = Math.floor(random() * (ceiling + 1))
      log('crm_retry', { operation, attempt, reason, delayMs })
      await delay(delayMs)
    }
  }

  return {
    upsertContact(message, log) {
      return post('/contacts/upsert', 'contact', { phone: message.phone }, message.messageId, log)
    },
    createTicket(message, triage, log) {
      return post('/tickets', 'ticket', { ...message, ...triage }, message.messageId, log)
    }
  }
}
