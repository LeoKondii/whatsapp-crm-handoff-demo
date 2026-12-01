# Handover

## Run the services separately

Run these commands from the repository root in two terminals. The string below is a synthetic secret for manual testing only. POSIX shells can set it with `export WEBHOOK_SECRET=local-demo-only`.

```powershell
# Terminal 1
node src/mockCrmServer.js

# Terminal 2
$env:WEBHOOK_SECRET = 'local-demo-only'
node src/server.js
```

For the default ports, use a third terminal to generate the signature and send a sample. The commands below use double quotes around the Node program so they also run in PowerShell. They assume both services are running with the settings above.

```sh
node --input-type=module -e "import { signBody } from './src/webhook.js'; const body = JSON.stringify({phone:'+12025550123',messageId:'manual-001',text:'Schedule furnace maintenance',timestamp:'2026-11-26T17:30:00Z'}); const r = await fetch('http://127.0.0.1:3000/webhook',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':signBody(body,'local-demo-only')},body}); console.log(r.status,await r.json());"
```

The first successful delivery returns HTTP 202 and `outcome: "crm"`. Repeating it in the same process returns HTTP 200 and `duplicate: true`. HTTP 202 can also report `outcome: "handoff"` with a reason and handoff ID.

## Configuration

| Variable | Default | Contract |
| --- | --- | --- |
| `WEBHOOK_SECRET` | Required | Shared HMAC secret. Set it in the environment. |
| `WEBHOOK_PORT` | 3000 | Loopback port. Use 0 for an ephemeral port. |
| `TRIAGE_TIMEOUT_MS` | 1000 | Time to wait for the classifier, from 1 to 5000 ms. |
| `CRM_BASE_URL` | `http://127.0.0.1:3001` | HTTP(S) origin without credentials, path, query or fragment. |
| `CRM_TIMEOUT_MS` | 500 | Time to receive response headers per attempt, from 1 to 5000 ms. |
| `CRM_MAX_ATTEMPTS` | 3 | From 1 to 5 attempts per operation, including the first. |
| `CRM_BASE_DELAY_MS` | 25 | Initial jitter ceiling, from 1 to 1000 ms. The ceiling doubles and caps at 1000 ms. |
| `MOCK_CRM_PORT` | 3001 | Loopback port. Use 0 for an ephemeral port. |
| `MOCK_CRM_MODE` | `success` | `success`, `intermittent503`, `rateLimit`, `timeout`, `offline`, or `badRequest`. |

The mock's intermittent mode returns 503 on the first request per endpoint in a fresh process. The rate-limit and bad-request modes return 429 and 400 respectively. Timeout withholds the response. Offline drops the socket. Tests can also inject a sequence of faults per endpoint with `createMockCrmServer({ plan })`.

## Webhook contract

- Send `POST /webhook` with `Content-Type: application/json` and UTF-8 JSON up to 16 KiB. Sign the exact body bytes using HMAC-SHA256 and send one `X-Hub-Signature-256: sha256=<64 hex characters>` header.
- The object has exactly four unique fields. Use an E.164-formatted `phone`, an ASCII `messageId` of 1 to 128 characters, nonblank `text` of up to 4096 UTF-16 code units, and an ISO 8601 UTC `timestamp` with optional millisecond precision. The timestamp is validated for format and calendar date. There is no freshness window in this synthetic sender contract.
- Message IDs begin with a letter or digit and may contain letters, digits, periods, underscores, colons and hyphens. A duplicate returns the same routing outcome and receives a new correlation ID.
- Expected rejections include 401 (authentication), 400 (JSON/UTF-8), 413 (body size), 415 (media type), 422 (payload) and 409 (message ID conflict). A 500 response uses a generic error message.

## Extension points

**CRM.** Replace the client in `src/crmClient.js` with a client exposing `upsertContact(message, log)` and `createTicket(message, decision, log)`. The mock identifies a contact by phone. The client treats a 2xx response as acknowledgment of a committed write and does not read its JSON. A real adapter should map contact identifiers and verify its API's response semantics. Add authentication using environment-managed credentials and establish what the provider guarantees for duplicate writes before enabling retries. The mock uses `Idempotency-Key` values of `contact:<messageId>` and `ticket:<messageId>`.

For expected CRM failures, throw `CrmError(operation, reason, attempts)` from `src/crmClient.js`. The webhook records these failures as handoffs. Use fixed diagnostic codes such as `ticket` and `http_400`. These fields appear in logs, so omit provider response bodies and customer data. Unexpected exceptions return HTTP 500 and release the delivery for retry.

**Triage.** Inject a `TriageProvider` into `createWebhookServer`. Its `classify(message, { signal })` method returns an intent and urgency, or a promise of that decision. The server validates the result and queues exceptions, invalid responses and timeouts as `triage_unavailable`. Pass the abort signal to the adapter's underlying request to stop it when triage times out. Define a separate safety policy and validation set before relying on a classifier for real service requests.

**Handoff and delivery state.** `getHandoffs()` exposes a defensive snapshot to in-process callers. Queue records contain an ID, timestamp, correlation ID, reason, message, decision and CRM diagnostics where applicable. There is no HTTP queue endpoint or consumer. A deployment would need persistent deduplication and a durable queue with restricted access, a retention policy and a consumer that can reconcile incomplete CRM operations. A live WhatsApp adapter would also need provider-specific verification, payload normalization and acknowledgment timing.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| HTTP 401 | The sender and server must use the same secret. Sign the serialized bytes you send, with one signature header. |
| HTTP 409 | Keep the message ID for retries of the same content. Use a new ID for a different message. |
| `crm_retry` | Find the operation, attempt, reason and delay in the correlated logs. 429, 502, 503, 504, transport errors and timeouts are retryable. Delay uses local jitter, including for 429. |
| `crm_failed` | Check the CRM origin and mock mode. Other HTTP statuses, including 400 and redirects, are terminal. If the ticket step failed, the contact may already exist. A timeout can also mean a write committed but its acknowledgment was lost. |
| Handoff ID returned | The webhook placed a record in the current process. Restarting it clears the queue and webhook deduplication state. |
| Caller times out | The webhook responds after triage and CRM work or handoff. With maximum built-in settings, the work can take up to about 63 seconds. The loopback webhook has a 70-second socket inactivity limit. |
| Startup fails | Check port conflicts, the installed Node version and the environment variable ranges. |
