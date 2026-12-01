import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createCrmClient } from '../src/crmClient.js'
import { close, listen } from '../src/http.js'
import { createMockCrmServer } from '../src/mockCrmServer.js'
import { createWebhookServer } from '../src/server.js'
import { signBody } from '../src/webhook.js'

const secret = randomBytes(32).toString('hex')
const scenarios = [
  { name: 'happy_path', mode: 'success', crmCalls: 2 },
  { name: 'duplicate_webhook', mode: 'success', crmCalls: 2, duplicate: true },
  { name: '503_recovered', mode: 'intermittent503', crmCalls: 4 },
  { name: 'crm_outage', mode: 'offline', crmCalls: 3, handoff: 'crm_unavailable' },
  { name: 'emergency', mode: 'offline', crmCalls: 0, handoff: 'emergency', text: 'I smell gas by the furnace.' }
]

for (const scenario of scenarios) {
  const mock = createMockCrmServer({ mode: scenario.mode })
  const crmUrl = await listen(mock.server)
  try {
    const print = (record) => console.log(JSON.stringify({ scenario: scenario.name, ...record }))
    const webhook = createWebhookServer({
      secret, crm: createCrmClient({ baseUrl: crmUrl }), logger: print
    })
    const url = await listen(webhook.server)
    try {
      const body = JSON.stringify({
        phone: '+12025550123', messageId: 'demo-' + scenario.name,
        text: scenario.text ?? 'Please schedule furnace maintenance.', timestamp: new Date().toISOString()
      })
      async function deliver(status) {
        const response = await fetch(url + '/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(body, secret) },
          body
        })
        const result = await response.json()
        assert.equal(response.status, status)
        assert.equal(result.outcome, scenario.handoff ? 'handoff' : 'crm')
        assert.equal(result.reason, scenario.handoff)
        assert.equal(result.duplicate, status === 200)
        return result
      }

      const result = await deliver(202)
      if (scenario.duplicate) await deliver(200)
      const { requests, contacts, tickets } = mock.snapshot()
      const handoffs = webhook.getHandoffs()
      assert.equal(requests.length, scenario.crmCalls)
      assert.equal(contacts.length, scenario.handoff ? 0 : 1)
      assert.equal(tickets.length, scenario.handoff ? 0 : 1)
      assert.equal(handoffs.length, scenario.handoff ? 1 : 0)
      if (scenario.handoff) assert.equal(handoffs[0].handoffId, result.handoffId)
      print({ event: 'scenario_passed', correlationId: result.correlationId,
        outcome: result.outcome, crmRequests: requests.length, tickets: tickets.length, handoffs: handoffs.length })
    } finally {
      await close(webhook.server)
    }
  } finally {
    await close(mock.server)
  }
}
