# WhatsApp-style webhook to CRM

Northstar Home Services is a fictional U.S. residential maintenance and HVAC business. This portfolio demo takes signed, synthetic messages over HTTP, creates CRM contacts and tickets when possible, and queues work for human review when automation cannot handle it.

## Run locally

Requires Node.js 24. The project uses the Node standard library and needs no dependency installation.

```sh
node scripts/run-demo.js
node --test
```

The demo starts its webhook and CRM on ephemeral loopback ports. It makes real local HTTP requests and checks both the response and the final CRM and queue state for each scenario. Each JSON line identifies its scenario. The process exits with an error if any assertion fails.

| Scenario | Expected result |
| --- | --- |
| Happy path | One contact and one ticket |
| Duplicate delivery | Same outcome, one contact and one ticket total |
| Intermittent HTTP 503 | Each endpoint recovers on the second attempt |
| CRM outage | Three failed contact attempts and one handoff |
| Emergency | One emergency handoff, zero CRM calls |

## Request flow

```mermaid
flowchart TD
    Sender["Synthetic WhatsApp-style sender"] --> Webhook["POST /webhook"]
    Webhook --> Validate["Verify HMAC and validate payload"]
    Validate --> Dedup{"Message ID and payload fingerprint"}
    Dedup -->|Replay| Cached["Reuse original result"]
    Dedup -->|Conflict| Conflict["HTTP 409"]
    Dedup -->|New| Triage["Local intent and urgency classification"]
    Triage -->|Emergency or classification failure| Handoff["In-memory human handoff queue"]
    Triage -->|Other| Contact["Mock CRM: upsert contact"]
    Contact -->|Success| Ticket["Mock CRM: create ticket"]
    Contact -->|Terminal failure| Handoff
    Ticket -->|Terminal failure| Handoff
```

1. The webhook checks the HMAC-SHA256 signature against the raw bytes, then validates the decoded payload.
2. A message ID and payload fingerprint identify a delivery. Concurrent resends share the first result. Resending that ID with different content returns HTTP 409.
3. A deterministic provider classifies intent and urgency. Emergencies and classification failures go directly to the handoff queue.
4. Other messages go through contact upsert and ticket creation. Transient failures get bounded retries with exponential full jitter. A terminal failure records the failed step in the queue.
5. Each delivery gets its own correlation ID. Logs contain a masked phone and structured events. Message text, message IDs, signatures and secrets stay out of the application logs.

| Reference | Contents |
| --- | --- |
| [Case study](docs/CASE_STUDY.md) | Scenario rationale and captured demo output |
| [Handover](docs/HANDOVER.md) | Manual run, request contract, configuration and extension points |
| [Source](src/) | Webhook, triage, CRM client and fault-injecting mock |
| [Tests](test/) | Unit tests and loopback HTTP integration tests |

Both servers bind to loopback. Idempotency records and handoffs live in memory for the life of each service instance. The demo uses a normalized WhatsApp-style payload, a simulated CRM and local classification.

Emergency detection uses a small set of English phrases for this fictional scenario. It can miss or misread other wording. The queue records a handoff for inspection and has no emergency dispatch or operator notification.
