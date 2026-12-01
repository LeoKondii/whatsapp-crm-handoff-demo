import assert from 'node:assert/strict'
import { request } from 'node:http'
import test from 'node:test'
import { CrmError, createCrmClient } from '../src/crmClient.js'
import { BODY_LIMIT, close, listen } from '../src/http.js'
import { createMockCrmServer } from '../src/mockCrmServer.js'
import { createWebhookServer } from '../src/server.js'
import { signBody } from '../src/webhook.js'

const secret = 'synthetic-test-secret'
const message = {
  phone: '+12025550123', messageId: 'test-hvac-001', text: 'Please service the furnace.',
  timestamp: '2026-11-26T17:30:00.000Z'
}

async function fixture(t, options = {}) {
  const mock = createMockCrmServer(options.mock)
  const baseUrl = await listen(mock.server)
  t.after(() => close(mock.server))
  const logs = []
  const delays = []
  const crm = createCrmClient({
    baseUrl, timeoutMs: 1000, random: () => 0.5, delay: async (ms) => { delays.push(ms) },
    ...options.crm
  })
  const webhook = createWebhookServer({
    secret, crm: options.crmAdapter ?? crm, logger: (record) => logs.push(record),
    triageProvider: options.triageProvider, triageTimeoutMs: options.triageTimeoutMs
  })
  const url = await listen(webhook.server)
  t.after(() => close(webhook.server))

  async function postRaw(body, headers = {}, path = '/webhook') {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(body, secret), ...headers },
      body
    })
    return { status: response.status, body: await response.json() }
  }
  return {
    ...webhook, url, logs, delays, snapshot: mock.snapshot, postRaw,
    post: (payload = message) => postRaw(JSON.stringify(payload))
  }
}

test('signed delivery writes one CRM contact and one ticket with masked correlated logs', async (t) => {
  const app = await fixture(t)
  const { status, body } = await app.post()
  assert.equal(status, 202)
  assert.equal(body.outcome, 'crm')
  assert.equal(body.duplicate, false)
  assert.deepEqual(app.snapshot(), {
    requests: [
      { operation: 'contact', key: 'contact:' + message.messageId },
      { operation: 'ticket', key: 'ticket:' + message.messageId }
    ],
    contacts: [{ phone: message.phone }],
    tickets: [{ ...message, intent: 'service_request', urgency: 'routine' }]
  })
  assert.deepEqual(app.getHandoffs(), [])
  assert.deepEqual(app.logs.map((entry) => entry.event),
    ['webhook_accepted', 'triage_completed', 'crm_succeeded', 'crm_succeeded', 'routed_to_crm'])
  assert.ok(app.logs.every((entry) => entry.phone === '+***0123' && entry.correlationId === body.correlationId))
  for (const privateValue of [secret, message.phone, message.text, message.messageId]) {
    assert.ok(!JSON.stringify(app.logs).includes(privateValue))
  }
})

test('concurrent and sequential duplicates share one CRM outcome, changed content returns 409', async (t) => {
  const app = await fixture(t)
  const results = await Promise.all(Array.from({ length: 8 }, () => app.post()))
  assert.equal(results.filter(({ status }) => status === 202).length, 1)
  assert.equal(results.filter(({ status, body }) => status === 200 && body.duplicate && body.outcome === 'crm').length, 7)
  assert.equal(new Set(results.map(({ body }) => body.correlationId)).size, 8)
  const reordered = { timestamp: message.timestamp.replace('.000Z', 'Z'), text: message.text,
    phone: message.phone, messageId: message.messageId }
  assert.equal((await app.post(reordered)).body.duplicate, true)
  const conflict = await app.post({ ...message, text: 'A different message' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error, 'message_id_conflict')
  assert.equal(app.snapshot().requests.length, 2)
})

test('invalid, missing, duplicated and mismatched-body signatures produce no side effects', async (t) => {
  const app = await fixture(t)
  const raw = JSON.stringify(message)
  for (const signature of ['sha256=xyz', signBody(raw + ' ', secret), signBody(raw, 'wrong')]) {
    const invalid = await app.postRaw(raw, { 'x-hub-signature-256': signature })
    assert.equal(invalid.status, 401)
    assert.equal(invalid.body.error, 'invalid_signature')
  }
  const missing = await fetch(app.url + '/webhook', {
    method: 'POST', body: raw, headers: { 'content-type': 'application/json' }
  })
  assert.equal(missing.status, 401)
  await missing.body.cancel()
  const duplicate = await new Promise((resolve, reject) => {
    const signature = signBody(raw, secret)
    const req = request(app.url + '/webhook', { method: 'POST', headers: {
      'content-type': 'application/json', 'x-hub-signature-256': [signature, signature]
    } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(raw)
  })
  assert.equal(duplicate, 401)
  assert.equal(app.snapshot().requests.length, 0)
  assert.equal(app.getHandoffs().length, 0)
  assert.ok(app.logs.every((record) => record.correlationId && !record.phone))
  assert.equal((await app.post()).status, 202)
})

test('request routing, byte limits, UTF-8, JSON, media type and schema are enforced', async (t) => {
  const app = await fixture(t)
  for (const [raw, headers, status, error] of [
    ['{', {}, 400, 'invalid_json'],
    [Buffer.from([0x22, 0xff, 0x22]), {}, 400, 'invalid_json'],
    [JSON.stringify(message), { 'content-type': 'text/plain' }, 415, 'expected_json'],
    [' '.repeat(BODY_LIMIT + 1), {}, 413, 'body_too_large'],
    [JSON.stringify({ ...message, timestamp: '2026-02-30T00:00:00Z' }), {}, 422, 'invalid_timestamp'],
    [JSON.stringify({ ...message, unexpected: true }), {}, 422, 'invalid_fields'],
    ['{"ph\\u006fne":0,' + JSON.stringify(message).slice(1), {}, 422, 'duplicate_fields']
  ]) {
    const result = await app.postRaw(raw, headers)
    assert.equal(result.status, status)
    assert.equal(result.body.error, error)
    assert.ok(result.body.correlationId)
  }
  const wrongMethod = await fetch(app.url + '/webhook')
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')
  assert.ok((await wrongMethod.json()).correlationId)
  const wrongPath = await app.postRaw('{}', {}, '/unknown')
  assert.equal(wrongPath.status, 404)
  assert.ok(wrongPath.body.correlationId)
  assert.equal(app.snapshot().requests.length, 0)
  assert.equal((await app.post({ ...message, text: 'Text includes "phone": and a newline\n' })).status, 202)
})

test('intermittent 503 recovers separately at both endpoints with stable keys', async (t) => {
  const app = await fixture(t, { mock: { mode: 'intermittent503' } })
  assert.equal((await app.post()).body.outcome, 'crm')
  const { requests, tickets, contacts } = app.snapshot()
  assert.deepEqual(requests.map(({ key }) => key), ['contact', 'contact', 'ticket', 'ticket']
    .map((operation) => operation + ':' + message.messageId))
  assert.equal(tickets.length, 1)
  assert.equal(contacts.length, 1)
  assert.deepEqual(app.logs.filter(({ event }) => event === 'crm_retry').map(({ reason }) => reason),
    ['http_503', 'http_503'])
})

test('429, 502 and 504 recover with capped exponential full jitter', async (t) => {
  const app = await fixture(t, {
    mock: { plan: { contact: [{ status: 429 }, { status: 502 }, { status: 504 }] } },
    crm: { maxAttempts: 4, baseDelayMs: 50, maxDelayMs: 150 }
  })
  assert.equal((await app.post()).body.outcome, 'crm')
  assert.deepEqual(app.delays, [25, 50, 75])
  assert.deepEqual(app.logs.filter(({ event }) => event === 'crm_retry').map(({ reason }) => reason),
    ['http_429', 'http_502', 'http_504'])
})

for (const [mode, reason, attempts] of [
  ['rateLimit', 'http_429', 3], ['timeout', 'timeout', 3], ['offline', 'network', 3],
  ['badRequest', 'http_400', 1]
]) {
  test(mode + ' falls back with the expected attempt count and one handoff', async (t) => {
    const app = await fixture(t, { mock: { mode }, crm: { timeoutMs: 250 } })
    const { status, body } = await app.post()
    assert.equal(status, 202)
    assert.equal(body.outcome, 'handoff')
    assert.equal(body.reason, 'crm_unavailable')
    const [handoff] = app.getHandoffs()
    assert.equal(handoff.handoffId, body.handoffId)
    assert.equal(handoff.correlationId, body.correlationId)
    assert.deepEqual(handoff.message, message)
    assert.deepEqual(handoff.decision, { intent: 'service_request', urgency: 'routine' })
    assert.equal(handoff.failure, reason)
    assert.equal(handoff.operation, 'contact')
    assert.equal(handoff.attempts, attempts)
    assert.deepEqual(app.snapshot().requests.map(({ operation }) => operation), Array(attempts).fill('contact'))
    assert.equal(app.delays.length, attempts - 1)
    const duplicate = await app.post()
    assert.equal(duplicate.status, 200)
    assert.equal(duplicate.body.duplicate, true)
    assert.equal(duplicate.body.handoffId, handoff.handoffId)
    assert.equal(app.getHandoffs().length, 1)
    assert.equal(app.snapshot().requests.length, attempts)
  })
}

test('ticket rejection retains the saved contact and identifies the incomplete operation', async (t) => {
  const app = await fixture(t, { mock: { plan: { ticket: [{ status: 400 }] } } })
  assert.equal((await app.post()).body.outcome, 'handoff')
  assert.equal(app.snapshot().contacts.length, 1)
  assert.equal(app.snapshot().tickets.length, 0)
  assert.equal(app.getHandoffs()[0].operation, 'ticket')
  assert.equal(app.getHandoffs()[0].attempts, 1)
})

test('retry after a committed ticket loses its response produces just one ticket', async (t) => {
  const app = await fixture(t, {
    mock: { plan: { ticket: [{ kind: 'afterCommitTimeout' }] } }, crm: { timeoutMs: 500 }
  })
  assert.equal((await app.post()).body.outcome, 'crm')
  const { requests, tickets } = app.snapshot()
  assert.equal(tickets.length, 1)
  assert.deepEqual(requests.filter(({ operation }) => operation === 'ticket').map(({ key }) => key),
    ['ticket:' + message.messageId, 'ticket:' + message.messageId])
  assert.ok(app.logs.some(({ event, reason }) => event === 'crm_retry' && reason === 'timeout'))
})

test('redirects are terminal and cannot forward a CRM POST to another URL', async (t) => {
  const app = await fixture(t, {
    mock: { plan: { contact: [{ status: 307, headers: { location: '/tickets' } }] } }
  })
  assert.equal((await app.post()).body.outcome, 'handoff')
  assert.equal(app.getHandoffs()[0].failure, 'http_307')
  assert.deepEqual(app.snapshot().requests.map(({ operation }) => operation), ['contact'])
})

test('emergency skips CRM and queues even when the CRM is offline', async (t) => {
  const app = await fixture(t, { mock: { mode: 'offline' } })
  const { body } = await app.post({ ...message, text: 'There is a strong smell of gas' })
  assert.equal(body.outcome, 'handoff')
  assert.equal(body.reason, 'emergency')
  assert.deepEqual(app.getHandoffs()[0].decision, { intent: 'emergency', urgency: 'emergency' })
  assert.equal(app.snapshot().requests.length, 0)
})

test('async triage provider is injected and its decision reaches the ticket', async (t) => {
  const app = await fixture(t, {
    triageProvider: { classify: async () => ({ intent: 'quote', urgency: 'urgent' }) }
  })
  assert.equal((await app.post()).body.outcome, 'crm')
  assert.equal(app.snapshot().tickets[0].intent, 'quote')
  assert.equal(app.snapshot().tickets[0].urgency, 'urgent')
})

test('provider failures and invalid output enter the queue without logging exception details', async (t) => {
  const app = await fixture(t, {
    triageProvider: { async classify({ messageId }) {
      if (messageId === message.messageId) throw new Error('private-provider-details')
      return { intent: 'unknown', urgency: 'routine' }
    } }
  })
  for (const messageId of [message.messageId, 'test-invalid-triage']) {
    const { body } = await app.post({ ...message, messageId })
    assert.equal(body.reason, 'triage_unavailable')
  }
  assert.equal(app.snapshot().requests.length, 0)
  assert.deepEqual(app.getHandoffs().map(({ decision }) => decision), [null, null])
  assert.ok(!JSON.stringify(app.logs).includes('private-provider-details'))
})

test('a hung triage provider gets an abort signal and duplicate deliveries share one handoff', async (t) => {
  const signals = []
  const app = await fixture(t, {
    triageTimeoutMs: 30,
    triageProvider: { classify(_message, { signal }) {
      signals.push(signal)
      return new Promise(() => {})
    } }
  })
  const deliveries = await Promise.all([app.post(), app.post()])
  assert.deepEqual(deliveries.map(({ status }) => status).sort(), [200, 202])
  const [handoff] = app.getHandoffs()
  assert.equal(handoff.reason, 'triage_unavailable')
  assert.ok(deliveries.every(({ body }) => body.handoffId === handoff.handoffId))
  assert.equal(app.getHandoffs().length, 1)
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, true)
  assert.equal(app.snapshot().requests.length, 0)
})

test('unexpected CRM adapter errors release delivery for retry and CrmError queues a handoff', async (t) => {
  let attempts = 0
  const app = await fixture(t, {
    crmAdapter: { async upsertContact() {
      if (++attempts === 1) throw new Error('private-adapter-details')
      throw new CrmError('contact', 'network', 1)
    } }
  })
  const failed = await app.post()
  assert.equal(failed.status, 500)
  assert.equal(failed.body.error, 'internal_error')
  assert.equal(app.getHandoffs().length, 0)
  assert.ok(!JSON.stringify(app.logs).includes('private-adapter-details'))
  const retried = await app.post()
  assert.equal(retried.status, 202)
  assert.equal(retried.body.duplicate, false)
  assert.equal(retried.body.reason, 'crm_unavailable')
  assert.equal(app.getHandoffs()[0].failure, 'network')
})
