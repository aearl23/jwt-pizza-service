# JWT Pizza — On-call runbook

This is the playbook for the chaos testing window. It assumes the alert rules in
`grafana/alerts/jwt-pizza-alerts.json` are applied to the Grafana stack and that
Grafana OnCall pages the on-call engineer.

Dashboards:

- **JWT Pizza Service Metrics** — `grafana/deliverable8dashboard.json`
- **JWT Pizza Service Logs** — `grafana/deliverable9dashboard.json`

## What pages you

| Alert | Meaning | First thing to check |
| --- | --- | --- |
| `JWT Pizza - HTTP 5xx responses` | More than 3 server errors in 10 minutes | Logs dashboard, `type=http`, `level=error` |
| `JWT Pizza - pizza creation failures` | The factory rejected more than 2 orders | Logs dashboard, `type=factory` response bodies |
| `JWT Pizza - factory returned 5xx` | The factory answered with a 5xx | The `responseBody` of the failed factory call |
| `JWT Pizza - unhandled exceptions` | An exception escaped a handler | Logs, `type=unhandledError`, read `message` and `stack` |
| `JWT Pizza - database errors` | A SQL statement failed | Logs, `type=db`, `level=error` |
| `JWT Pizza - slow pizza creation` | Factory calls average over 2s | Is it a 20+ pizza order, or the factory degrading? |
| `JWT Pizza - slow HTTP responses` | Request latency over 1s | Compare DB and factory latency in the logs |
| `JWT Pizza - CPU / memory saturation` | The task is resource constrained | ECS service metrics, scale or restart |
| `JWT Pizza - login failures` | More than 20 failed logins in 10 min | Credential stuffing, or the auth path is broken |
| `JWT Pizza - service stopped reporting` | No requests for 15 minutes | Health endpoint, ECS task state |

## First five minutes

1. **Acknowledge the page in OnCall.** The 80% of this deliverable is response
   time, so acknowledge before you start investigating.
2. **Confirm the symptom is real.** From a terminal:

   ```bash
   curl -s https://pizza-service.pizzeriaaaronearl.click/ | jq
   curl -s https://pizza-service.pizzeriaaaronearl.click/api/docs | jq '.version'
   ```

   A 200 with a version date means the task is alive. Then place one order (the
   `scripts/simulate-traffic.js --duration 1 --interval 5` command is the fastest
   way) and see what the order returns.

3. **Open the logs dashboard and filter `level=error`.** The HTTP logger records
   the request and response bodies, so the failing request is visible without
   reproducing it.

## Diagnosing factory chaos

The order endpoint logs both the request to the factory and the factory's
response body. When chaos is active the response contains a message and a
`followLinkToEndChaos` URL. That URL is also passed through to the API response
of `POST /api/order`.

1. In the logs dashboard, filter `type=factory` and look at the newest
   `phase=response` entry.
2. Read `responseBody.message` and `responseBody.reportUrl`.
3. Open the `reportUrl` in a browser, or use the JWT Pizza Factory vendor
   account (**Initiate chaos** page).

The factory's instructions tell you exactly which operational action ends the
chaos. No application code change is required.

## Remediation

Do the action the factory reports. In previous runs this has been ending the
chaos from the vendor account; the service recovers on the next orders without a
redeploy.

If the factory is healthy but the service is failing:

- **5xx on a single task, healthy logs elsewhere** — restart the ECS service
  (it is configured to replace tasks automatically).
- **CPU or memory saturation** — scale the ECS service out, or raise the task
  size, then redeploy.
- **Database errors** — check RDS CPU/connections; the connection pool is per
  task, so a stuck task can exhaust the limit.

## Verifying recovery

1. Place a fresh order:

   ```bash
   node scripts/simulate-traffic.js --duration 2 --interval 10
   ```

2. The order returns `200` with a `jwt`.
3. In Grafana the `pizza_creation_failures_total` rate returns to zero and the
   `JWT Pizza - pizza creation failures` alert returns to **Normal**.
4. Resolve the incident in OnCall with a short note.

## Testing the alerts before the real incident

The service exposes an admin-only chaos endpoint that injects latency and/or
failures for a bounded window. Use it to prove the alert path works end to end:

```bash
TOKEN=$(curl -s -X PUT https://pizza-service.pizzeriaaaronearl.click/api/auth \
  -H 'Content-Type: application/json' \
  -d '{"email":"a@jwt.com","password":"admin"}' | jq -r .token)

# 40% of requests fail for 10 minutes
curl -s -X POST https://pizza-service.pizzeriaaaronearl.click/api/chaos \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"failRate":0.4,"durationMinutes":10,"reason":"alert validation"}' | jq

# watch the alert fire, then stop it early
curl -s -X DELETE https://pizza-service.pizzeriaaaronearl.click/api/chaos \
  -H "Authorization: Bearer $TOKEN" | jq
```

The state always expires (30 minutes maximum), so a forgotten test cannot leave
production broken.

## Traffic during the window

Keep traffic running for the whole window so the alert rules have data:

```bash
node scripts/simulate-traffic.js --duration 420 --interval 30
```

Use `tmux` or `nohup ... &` so it survives a closed terminal. `--pizzas 20`
creates a large order that deliberately stresses the factory; only use it when
testing latency alerts, not while diagnosing a real incident.

## After the incident

Write the report from `incidentReports/template.md` into
`incidentReports/incident-N.md` in the `jwt-pizza` repository:

- timestamps of the alert, acknowledgement, remediation, and recovery
- which alert fired (or which rule had to be added because nothing fired)
- the exact evidence from the logs that identified the cause
- the remediation action and how recovery was verified
