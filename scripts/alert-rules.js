#!/usr/bin/env node
/**
 * Alert rule definitions for the JWT Pizza service.
 *
 * These are kept in code so the rules can be reviewed, regenerated, and applied
 * with `scripts/apply-alerts.js` instead of being clicked together in the
 * Grafana UI. Prometheus rules watch the OTLP metrics; Loki rules watch the
 * structured logs.
 *
 * Thresholds are deliberately low: this is a teaching stack with light traffic,
 * so a handful of failures over ten minutes is already a real incident.
 */

const RUNBOOK_URL =
  'https://github.com/aearl23/jwt-pizza-service/blob/main/docs/chaos-runbook.md';

/** Build the Grafana alert query for a Prometheus expression. */
function promQuery(refId, expr, lookbackSeconds) {
  return {
    refId,
    queryType: '',
    relativeTimeRange: { from: lookbackSeconds, to: 0 },
    datasourceUid: '__PROM_UID__',
    model: {
      editorMode: 'code',
      expr,
      instant: false,
      range: true,
      refId,
    },
  };
}

/** Build the Grafana alert query for a Loki log expression. */
function lokiQuery(refId, expr, lookbackSeconds) {
  return {
    refId,
    queryType: '',
    relativeTimeRange: { from: lookbackSeconds, to: 0 },
    datasourceUid: '__LOKI_UID__',
    model: {
      datasource: { type: 'loki', uid: '__LOKI_UID__' },
      editorMode: 'code',
      expr,
      queryType: 'range',
      refId,
    },
  };
}

/** Reduce a time series to a single value so the threshold can evaluate it. */
function reduce(refId, expression) {
  return {
    refId,
    queryType: '',
    relativeTimeRange: { from: 0, to: 0 },
    datasourceUid: '__expr__',
    model: {
      datasource: { type: '__expr__', uid: '__expr__' },
      expression,
      refId,
      type: 'reduce',
      reducer: 'last',
      settings: { mode: 'dropNN' },
    },
  };
}

/** Threshold reducer node shared by every rule. */
function threshold(refId, expression, evaluator) {
  return {
    refId,
    queryType: '',
    relativeTimeRange: { from: 0, to: 0 },
    datasourceUid: '__expr__',
    model: {
      conditions: [
        {
          evaluator,
          operator: { type: 'and' },
          query: { params: [expression] },
          reducer: { params: [], type: 'last' },
          type: 'query',
        },
      ],
      datasource: { type: '__expr__', uid: '__expr__' },
      expression,
      refId,
      type: 'threshold',
    },
  };
}

const DEFS = [
  {
    uid: 'jwt-pizza-http-5xx',
    title: 'JWT Pizza - HTTP 5xx responses',
    kind: 'prom',
    expr: 'sum(increase(http_requests_total{status=~"5.."}[10m]))',
    lookback: 600,
    evaluator: { type: 'gt', params: [3] },
    for: '2m',
    severity: 'critical',
    noDataState: 'OK',
    summary: 'The service is returning server errors',
    description:
      'More than 3 responses with a 5xx status in the last 10 minutes. Open the "JWT Pizza Service Logs" dashboard, filter type=http level=error, and look at the responseBody of the failing requests.',
  },
  {
    uid: 'jwt-pizza-pizza-failures',
    title: 'JWT Pizza - pizza creation failures',
    kind: 'prom',
    expr: 'sum(increase(pizza_creation_failures_total[10m]))',
    lookback: 600,
    evaluator: { type: 'gt', params: [2] },
    for: '2m',
    severity: 'critical',
    noDataState: 'OK',
    summary: 'The pizza factory is rejecting orders',
    description:
      'More than 2 pizzas failed to be created in the last 10 minutes. Check the factory response body in the logs (type=factory) for the failure message and its report link.',
  },
  {
    uid: 'jwt-pizza-pizza-latency',
    title: 'JWT Pizza - slow pizza creation',
    kind: 'prom',
    expr: 'avg_over_time(pizza_creation_duration_ms[10m])',
    lookback: 600,
    evaluator: { type: 'gt', params: [2000] },
    for: '5m',
    severity: 'warning',
    noDataState: 'OK',
    summary: 'Pizza creation is slower than 2 seconds',
    description:
      'The average factory call has exceeded 2 seconds for five minutes. Large orders (20+ pizzas) are expected to be slow; anything else means the factory is degraded.',
  },
  {
    uid: 'jwt-pizza-http-latency',
    title: 'JWT Pizza - slow HTTP responses',
    kind: 'prom',
    expr: 'avg_over_time(http_request_duration_ms[10m])',
    lookback: 600,
    evaluator: { type: 'gt', params: [1000] },
    for: '5m',
    severity: 'warning',
    noDataState: 'OK',
    summary: 'Request latency is above 1 second',
    description:
      'The service average response time has been above 1 second for five minutes. Check the database and the factory for the slow dependency.',
  },
  {
    uid: 'jwt-pizza-cpu-saturation',
    title: 'JWT Pizza - CPU saturation',
    kind: 'prom',
    expr: 'avg_over_time(system_cpu_usage_percent[10m])',
    lookback: 600,
    evaluator: { type: 'gt', params: [80] },
    for: '10m',
    severity: 'warning',
    noDataState: 'OK',
    summary: 'CPU usage is above 80%',
    description:
      'Sustained CPU above 80% for ten minutes. Scale the ECS service or look for a hot loop in the logs.',
  },
  {
    uid: 'jwt-pizza-memory-saturation',
    title: 'JWT Pizza - memory saturation',
    kind: 'prom',
    expr: 'avg_over_time(system_memory_usage_percent[10m])',
    lookback: 600,
    evaluator: { type: 'gt', params: [85] },
    for: '10m',
    severity: 'warning',
    noDataState: 'OK',
    summary: 'Memory usage is above 85%',
    description:
      'Sustained memory above 85% for ten minutes. A restart is the short term fix; check for a leak afterwards.',
  },
  {
    uid: 'jwt-pizza-no-metrics',
    title: 'JWT Pizza - service stopped reporting',
    kind: 'prom',
    expr: 'sum(increase(http_requests_total[15m]))',
    lookback: 900,
    evaluator: { type: 'lt', params: [1] },
    for: '15m',
    severity: 'warning',
    noDataState: 'Alerting',
    summary: 'No traffic has been seen for 15 minutes',
    description:
      'The service received no requests for 15 minutes, or it stopped reporting metrics entirely. Expected outside of the load window; verify the health endpoint before assuming an outage.',
  },
  {
    uid: 'jwt-pizza-auth-failures',
    title: 'JWT Pizza - login failures',
    kind: 'prom',
    expr: 'sum(increase(auth_attempts_total{result="failure"}[10m]))',
    lookback: 600,
    evaluator: { type: 'gt', params: [20] },
    for: '5m',
    severity: 'warning',
    noDataState: 'OK',
    summary: 'A burst of failed logins',
    description:
      'More than 20 failed logins in ten minutes. Either a credential stuffing attempt or the auth path is broken.',
  },
  {
    uid: 'jwt-pizza-unhandled-exceptions',
    title: 'JWT Pizza - unhandled exceptions',
    kind: 'loki',
    expr: 'sum(count_over_time({component="jwt-pizza-service", type="unhandledError"} [5m]))',
    lookback: 300,
    evaluator: { type: 'gt', params: [0] },
    for: '1m',
    severity: 'critical',
    noDataState: 'OK',
    summary: 'An exception escaped a request handler',
    description:
      'At least one unhandled exception was logged in the last five minutes. Open the log dashboard filtered on type=unhandledError and read the message and stack.',
  },
  {
    uid: 'jwt-pizza-factory-errors',
    title: 'JWT Pizza - factory returned 5xx',
    kind: 'loki',
    expr: 'sum(count_over_time({component="jwt-pizza-service", type="factory"} | json | status >= 500 [5m]))',
    lookback: 300,
    evaluator: { type: 'gt', params: [0] },
    for: '2m',
    severity: 'critical',
    noDataState: 'OK',
    summary: 'The pizza factory is returning 5xx responses',
    description:
      'The logs show the factory answering with a 5xx status. Read the responseBody field: it contains the factory error message and the link used to end chaos.',
  },
  {
    uid: 'jwt-pizza-db-errors',
    title: 'JWT Pizza - database errors',
    kind: 'loki',
    expr: 'sum(count_over_time({component="jwt-pizza-service", type="db", level="error"} [5m]))',
    lookback: 300,
    evaluator: { type: 'gt', params: [0] },
    for: '2m',
    severity: 'critical',
    noDataState: 'OK',
    summary: 'A database query failed',
    description:
      'A SQL statement returned an error in the last five minutes. Open the log dashboard filtered on type=db level=error to see the statement and the driver message.',
  },
  {
    uid: 'jwt-pizza-http-error-logs',
    title: 'JWT Pizza - server errors in logs',
    kind: 'loki',
    expr: 'sum(count_over_time({component="jwt-pizza-service", type="http", level="error"} [5m]))',
    lookback: 300,
    evaluator: { type: 'gt', params: [5] },
    for: '2m',
    severity: 'critical',
    noDataState: 'OK',
    summary: 'More than five 5xx responses in the logs',
    description:
      'The HTTP logger recorded more than five 5xx responses in five minutes. This is the log-side counterpart of the HTTP 5xx metric alert.',
  },
];

/** Expand the compact definitions into Grafana API alert rule payloads. */
function buildRules() {
  return DEFS.map((def) => ({
    uid: def.uid,
    title: def.title,
    ruleGroup: 'jwt-pizza-service',
    folderUID: '__FOLDER_UID__',
    orgID: 1,
    condition: 'C',
    noDataState: def.noDataState,
    execErrState: 'Error',
    for: def.for,
    isPaused: false,
    labels: { severity: def.severity, team: 'jwt-pizza' },
    annotations: {
      summary: def.summary,
      description: def.description,
      runbook_url: RUNBOOK_URL,
    },
    data: [
      def.kind === 'prom'
        ? promQuery('A', def.expr, def.lookback)
        : lokiQuery('A', def.expr, def.lookback),
      // A range query returns a time series; the reduce node turns it into the
      // single value that the threshold can compare against.
      reduce('B', 'A'),
      threshold('C', 'B', def.evaluator),
    ],
  }));
}

module.exports = { buildRules, DEFS, RUNBOOK_URL };
