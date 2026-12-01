import assert from 'node:assert/strict'
import test from 'node:test'
import { localTriageProvider, validateDecision } from '../src/triage.js'
import { hasValidSignature, maskPhone, signBody, validatePayload } from '../src/webhook.js'

const input = {
  phone: '+12025550123', messageId: 'wamid.A:1-2_3', text: 'Please service the furnace.',
  timestamp: '2026-11-26T17:30:00Z'
}

test('HMAC matches a fixed SHA-256 vector and authenticates only the original bytes', () => {
  const bytes = Buffer.from('The quick brown fox jumps over the lazy dog')
  const known = 'sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8'
  assert.equal(signBody(bytes, 'key'), known)
  assert.equal(hasValidSignature(bytes, [known], 'key'), true)
  for (const headers of [undefined, [], [known, known], ['sha1=' + known.slice(7)],
    [known + '\n'], [known.slice(0, -1)], [known.slice(0, -1) + 'g']]) {
    assert.equal(hasValidSignature(bytes, headers, 'key'), false)
  }
  assert.equal(hasValidSignature(Buffer.concat([bytes, Buffer.from(' ')]), [known], 'key'), false)
  assert.equal(hasValidSignature(bytes, [known], 'wrong'), false)
})

test('validation canonicalizes UTC milliseconds and requires all four fields', () => {
  assert.deepEqual(validatePayload(input), { ...input, timestamp: '2026-11-26T17:30:00.000Z' })
  for (const invalid of [null, [], {}, { ...input, extra: true }, { ...input, timestamp: undefined, extra: true }]) {
    assert.throws(() => validatePayload(invalid), { status: 422 })
  }
})

test('validation rejects malformed field values and impossible timestamps', () => {
  const cases = {
    phone: ['+02025550123', '12025550123', '+1 2025550123', '+12025550123\n', '+1234567890123456', 123],
    messageId: ['', '-bad', 'id\n', 'a'.repeat(129), 'with space', 1],
    text: ['', ' \t\n', 'x'.repeat(4097), 'bad\u0000', '\ud800', {}],
    timestamp: ['2026-02-29T00:00:00Z', '2026-11-26T24:00:00Z', '2026-11-26T17:30:00+00:00',
      '2026-11-26T17:30:00Z\n', '2026-11-26', 0]
  }
  for (const [field, values] of Object.entries(cases)) {
    for (const value of values) {
      assert.throws(() => validatePayload({ ...input, [field]: value }), { status: 422 })
    }
  }
})

test('triage gives emergencies precedence and classifies intent and urgency independently', () => {
  for (const [text, intent, urgency] of [
    ['Can I get a quote? I smell natural gas.', 'emergency', 'emergency'],
    ['Gas is leaking in the basement', 'emergency', 'emergency'],
    ['We have gas leaking near the furnace', 'emergency', 'emergency'],
    ['There is a strong smell of gas', 'emergency', 'emergency'],
    ['My furnace is smoking', 'emergency', 'emergency'],
    ['The outlet is sparking', 'emergency', 'emergency'],
    ['No heat, please come ASAP', 'service_request', 'urgent'],
    ['Can I get an estimate today?', 'quote', 'urgent'],
    ['Schedule furnace maintenance', 'service_request', 'routine'],
    ['Thanks for the update', 'other', 'routine']
  ]) {
    assert.deepEqual(localTriageProvider.classify({ text }), { intent, urgency })
  }
  assert.throws(() => validateDecision({ intent: 'emergency', urgency: 'routine' }))
  assert.throws(() => validateDecision({ intent: 'unknown', urgency: 'routine' }))
})

test('masking preserves a short suffix without exposing the full number', () => {
  assert.equal(maskPhone(input.phone), '+***0123')
  assert.equal(maskPhone('+12'), '+***2')
  assert.equal(maskPhone('+12345'), '+***45')
})
