import { createHmac, timingSafeEqual } from 'node:crypto'
import { HttpError, parseJson } from './http.js'

const PHONE = /^\+[1-9]\d{1,14}$/u
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u
const FIELDS = ['phone', 'messageId', 'text', 'timestamp']

export function signBody(bytes, secret) {
  return 'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex')
}

export function hasValidSignature(bytes, headers, secret) {
  if (headers?.length !== 1) return false
  const signature = headers[0]
  if (signature.length !== 71 || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false
  const expected = Buffer.from(signBody(bytes, secret).slice(7), 'hex')
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
}

function matchesEntire(value, regex) {
  return typeof value === 'string' && regex.exec(value)?.[0] === value
}

export function validatePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== FIELDS.length || !FIELDS.every((key) => Object.hasOwn(value, key))) {
    throw new HttpError(422, 'invalid_fields')
  }
  const { phone, messageId, text, timestamp } = value
  if (!matchesEntire(phone, PHONE)) throw new HttpError(422, 'invalid_phone')
  if (!matchesEntire(messageId, MESSAGE_ID)) throw new HttpError(422, 'invalid_message_id')
  if (typeof text !== 'string' || !text.isWellFormed() || !text.trim() || text.length > 4096 ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) {
    throw new HttpError(422, 'invalid_text')
  }

  const parsed = matchesEntire(timestamp, TIMESTAMP) ? new Date(timestamp) : null
  const canonical = parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
  if (!canonical || (canonical !== timestamp && canonical.replace('.000Z', 'Z') !== timestamp)) {
    throw new HttpError(422, 'invalid_timestamp')
  }
  return { phone, messageId, text, timestamp: canonical }
}

export function maskPhone(phone) {
  const visible = Math.min(4, Math.floor((phone.length - 1) / 2))
  return '+***' + phone.slice(-visible)
}

export function parseWebhookPayload(bytes) {
  const { source, value } = parseJson(bytes)
  const message = validatePayload(value)
  // Four string keys and four string values remain after schema validation.
  // Extra string tokens in valid JSON expose keys that JSON.parse overwrote.
  if ([...source.matchAll(/"(?:[^"\\]|\\.)*"/gu)].length !== FIELDS.length * 2) {
    throw new HttpError(422, 'duplicate_fields')
  }
  return message
}
