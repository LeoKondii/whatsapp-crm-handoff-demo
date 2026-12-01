/**
 * @typedef {{ intent: 'emergency' | 'service_request' | 'quote' | 'other',
 *             urgency: 'emergency' | 'urgent' | 'routine' }} TriageDecision
 * @typedef {{ classify(message: ReturnType<typeof import('./webhook.js').validatePayload>,
 *             context: { signal: AbortSignal }): TriageDecision | Promise<TriageDecision> }} TriageProvider
 */

const FUEL_HAZARD = /\b(?:gas (?:leak(?:ing)?|smell|odor)|gas is leaking|(?:smell|smells|smelling) (?:like )?(?:natural )?gas|(?:smell|odor) of (?:natural )?gas|carbon monoxide)\b/i
const FIRE_HAZARD = /\b(?:smoke|smoking|fire|sparks?|sparking)\b/i

/** @type {TriageProvider} */
export const localTriageProvider = {
  classify({ text }) {
    if (FUEL_HAZARD.test(text) || FIRE_HAZARD.test(text)) {
      return { intent: 'emergency', urgency: 'emergency' }
    }

    const urgency = /\b(urgent|asap|today|no (?:heat|cooling|ac|a\/c))\b/i.test(text) ? 'urgent' : 'routine'
    if (/\b(quote|estimate|pricing)\b/i.test(text)) return { intent: 'quote', urgency }
    if (/\b(hvac|ac|a\/c|furnace|heat|cooling|repair|maintenance|service)\b/i.test(text)) {
      return { intent: 'service_request', urgency }
    }
    return { intent: 'other', urgency }
  }
}

export function validateDecision(decision) {
  if (!decision ||
      !['emergency', 'service_request', 'quote', 'other'].includes(decision.intent) ||
      !['emergency', 'urgent', 'routine'].includes(decision.urgency) ||
      (decision.intent === 'emergency') !== (decision.urgency === 'emergency')) {
    throw new Error('invalid_triage_decision')
  }
  return { intent: decision.intent, urgency: decision.urgency }
}

export async function classifyWithDeadline(provider, message, timeoutMs) {
  const controller = new AbortController()
  let timer
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('triage_timeout'))
        controller.abort()
      }, timeoutMs)
    })
    const classification = provider.classify(message, { signal: controller.signal })
    return validateDecision(await Promise.race([classification, deadline]))
  } finally {
    clearTimeout(timer)
  }
}
