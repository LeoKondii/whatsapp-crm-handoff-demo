# Northstar Home Services case study

Northstar Home Services is a fictional U.S. residential maintenance and HVAC business. All messages are synthetic. The observations below come from a local simulation with no customer data, live WhatsApp traffic, production CRM or measured business outcomes.

## Problem

A residential service team needs inbound messages recorded in its CRM. A repeat delivery should not create another ticket. A temporary CRM failure should give the integration a chance to recover. A message that signals an emergency or cannot be recorded needs a separate path for human review.

## Design

The webhook authenticates the original request bytes and reserves the message ID before awaiting the first result. The CRM client uses a stable idempotency key per operation so it can retry a write when the original request may already have committed. The demo mock honors that key. If ticket creation fails after contact upsert, the handoff identifies the ticket as the incomplete step.

The local classifier uses English keyword rules. Its provider contract lets an integrator replace classification while preserving routing and failure handling. The handoff is an in-process record that the demo can inspect. It does not page an operator or provide emergency dispatch.

## Observed demo run

Selected JSON lines from one run of `node scripts/run-demo.js` using Node.js v24.20.0. The port allocations, correlation IDs, handoff IDs and jitter vary by run. Counts come from assertions against the mock CRM and handoff queue.

```jsonl
{"scenario":"happy_path","event":"scenario_passed","correlationId":"f2fca845-fdb4-47fd-a1c9-3e63020d56e5","outcome":"crm","crmRequests":2,"tickets":1,"handoffs":0}
{"scenario":"duplicate_webhook","timestamp":"2026-11-26T17:39:55.808Z","correlationId":"0b5f7991-f74c-4bbb-a0cd-f5af3cf77629","event":"duplicate_delivery","phone":"+***0123"}
{"scenario":"duplicate_webhook","event":"scenario_passed","correlationId":"8a816072-51d1-4fbc-8bda-86dbd2ad9d7b","outcome":"crm","crmRequests":2,"tickets":1,"handoffs":0}
{"scenario":"503_recovered","timestamp":"2026-11-26T17:39:55.823Z","correlationId":"f7dde44c-52e5-4d66-9872-938806d059b1","event":"crm_retry","phone":"+***0123","operation":"contact","attempt":1,"reason":"http_503","delayMs":8}
{"scenario":"503_recovered","timestamp":"2026-11-26T17:39:55.850Z","correlationId":"f7dde44c-52e5-4d66-9872-938806d059b1","event":"crm_succeeded","phone":"+***0123","operation":"contact","attempt":2,"status":200}
{"scenario":"503_recovered","timestamp":"2026-11-26T17:39:55.852Z","correlationId":"f7dde44c-52e5-4d66-9872-938806d059b1","event":"crm_retry","phone":"+***0123","operation":"ticket","attempt":1,"reason":"http_503","delayMs":22}
{"scenario":"503_recovered","timestamp":"2026-11-26T17:39:55.892Z","correlationId":"f7dde44c-52e5-4d66-9872-938806d059b1","event":"crm_succeeded","phone":"+***0123","operation":"ticket","attempt":2,"status":201}
{"scenario":"503_recovered","event":"scenario_passed","correlationId":"f7dde44c-52e5-4d66-9872-938806d059b1","outcome":"crm","crmRequests":4,"tickets":1,"handoffs":0}
{"scenario":"crm_outage","timestamp":"2026-11-26T17:39:55.989Z","correlationId":"788cc3bf-b63a-460e-9ac5-84f39ad3690e","event":"handoff_queued","phone":"+***0123","handoffId":"49f31fb6-6e3c-4cf1-a243-f598541a1deb","reason":"crm_unavailable","operation":"contact","failure":"network","attempts":3}
{"scenario":"crm_outage","event":"scenario_passed","correlationId":"788cc3bf-b63a-460e-9ac5-84f39ad3690e","outcome":"handoff","crmRequests":3,"tickets":0,"handoffs":1}
{"scenario":"emergency","timestamp":"2026-11-26T17:39:55.997Z","correlationId":"ef739cbd-27a7-4eef-97eb-654a93a14b75","event":"handoff_queued","phone":"+***0123","handoffId":"0f3dc318-8afe-4137-865f-5e8157c194e9","reason":"emergency"}
{"scenario":"emergency","event":"scenario_passed","correlationId":"ef739cbd-27a7-4eef-97eb-654a93a14b75","outcome":"handoff","crmRequests":0,"tickets":0,"handoffs":1}
```

The duplicate request has its own correlation ID. Both deliveries shared one result and produced one ticket. In the 503 scenario, both CRM operations returned success on attempt two. A socket disconnect simulated the outage and produced one handoff after the third contact attempt. The emergency scenario produced a handoff without contacting the CRM.

Run `node --test` for additional cases including rate-limit exhaustion, a lost response after a successful write, CRM timeout and a terminal HTTP 400.
