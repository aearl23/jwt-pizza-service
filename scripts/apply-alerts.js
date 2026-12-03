#!/usr/bin/env node
/**
 * Applies the alert rules in scripts/alert-rules.js to a Grafana stack.
 *
 * Usage:
 *   GRAFANA_URL=https://aaron2f75.grafana.net \
 *   GRAFANA_TOKEN=glsa_xxx \
 *   node scripts/apply-alerts.js
 *
 *   node scripts/apply-alerts.js --write      # regenerate the JSON artifact
 *   node scripts/apply-alerts.js --dry-run    # show the plan, change nothing
 *
 * The script is idempotent: rules are matched by uid, so running it again
 * updates the existing definitions instead of creating duplicates.
 *
 * The token needs: alert.rules:write, alert.notifications:write,
 * datasources:read, folders:read/create.
 */

const fs = require('fs');
const path = require('path');
const { buildRules, DEFS } = require('./alert-rules.js');

const FOLDER_TITLE = 'JWT Pizza';
const CONTACT_POINT_HINT =
  'No Grafana OnCall contact point found. Create one in Grafana OnCall ' +
  '(Integrations -> JWT Pizza -> copy the contact point) and re-run this script.';

const args = process.argv.slice(2);
const WRITE_ONLY = args.includes('--write');
const DRY_RUN = args.includes('--dry-run');

const GRAFANA_URL = (process.env.GRAFANA_URL || 'https://aaron2f75.grafana.net').replace(/\/+$/, '');
const TOKEN = process.env.GRAFANA_TOKEN || '';

async function api(method, pathname, body, { allow404 = false } = {}) {
  const response = await fetch(`${GRAFANA_URL}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'X-Disable-Provenance': 'true',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }

  if (response.status === 404 && allow404) {
    return { ok: false, status: 404, body: parsed };
  }

  if (!response.ok) {
    const detail = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    throw new Error(`${method} ${pathname} -> ${response.status} ${detail}`);
  }

  return { ok: true, status: response.status, body: parsed };
}

function replacePlaceholders(value, replacements) {
  if (typeof value === 'string') {
    return Object.entries(replacements).reduce(
      (text, [placeholder, replacement]) => text.split(placeholder).join(replacement),
      value
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => replacePlaceholders(item, replacements));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replacePlaceholders(item, replacements)])
    );
  }
  return value;
}

function writeArtifact() {
  const target = path.join(__dirname, '..', 'grafana', 'alerts', 'jwt-pizza-alerts.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(buildRules(), null, 2)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), target)} (${DEFS.length} rules)`);
}

async function findDatasources() {
  const { body } = await api('GET', '/api/datasources');

  // Prefer the canonical Grafana Cloud data source uids. There are several
  // loki-typed data sources (alert state history, usage insights) that are not
  // the log store.
  const prometheus =
    body.find((ds) => ds.uid === 'grafanacloud-prom') ||
    body.find((ds) => ds.type === 'prometheus' && /-prom$/.test(ds.name));
  const loki =
    body.find((ds) => ds.uid === 'grafanacloud-logs') ||
    body.find((ds) => ds.type === 'loki' && /-logs$/.test(ds.name));

  if (!prometheus) {
    throw new Error('No Prometheus datasource found. Is the Grafana Cloud metrics stack connected?');
  }
  if (!loki) {
    throw new Error('No Loki datasource found. Is the Grafana Cloud logs stack connected?');
  }

  return {
    prometheus,
    loki,
    replacements: {
      __PROM_UID__: prometheus.uid,
      __LOKI_UID__: loki.uid,
    },
  };
}

async function ensureFolder() {
  const { body } = await api('GET', '/api/folders');
  const existing = body.find((folder) => folder.title === FOLDER_TITLE);
  if (existing) {
    return existing;
  }
  const created = await api('POST', '/api/folders', { title: FOLDER_TITLE });
  return created.body;
}

async function findOnCallContactPoint() {
  const { body } = await api('GET', '/api/v1/provisioning/contact-points');
  const oncall = body.find(
    (point) => point.type === 'oncall' || /oncall/i.test(point.name) || /oncall/i.test(point.type)
  );
  return oncall || null;
}

async function ensureRoute(contactPointName) {
  const { body } = await api('GET', '/api/v1/provisioning/policies');
  const policy = body.route ? body.route : body;
  policy.routes = policy.routes || [];

  const alreadyRouted = policy.routes.some((route) =>
    (route.object_matchers || []).some(
      (matcher) => matcher[0] === 'team' && matcher[1] === '=' && matcher[2] === 'jwt-pizza'
    )
  );

  if (alreadyRouted) {
    return 'already routed';
  }

  if (DRY_RUN) {
    return `would add route team=jwt-pizza -> ${contactPointName}`;
  }

  const route = {
    receiver: contactPointName,
    object_matchers: [['team', '=', 'jwt-pizza']],
    group_by: ['alertname'],
    routes: [],
    continue: false,
  };

  // Insert ahead of the default route so our alerts win, but never touch other
  // teams' routes.
  policy.routes.unshift(route);

  try {
    await api('PUT', '/api/v1/provisioning/policies', policy);
    return `added route team=jwt-pizza -> ${contactPointName}`;
  } catch (err) {
    return `could not update notification policy (${err.message.split('\n')[0]})`;
  }
}

async function upsertRules(replacements) {
  const rules = replacePlaceholders(buildRules(), replacements);
  const results = [];

  for (const rule of rules) {
    if (DRY_RUN) {
      results.push(`${rule.uid}: would be upserted`);
      continue;
    }

    const existing = await api('GET', `/api/v1/provisioning/alert-rules/${rule.uid}`, undefined, {
      allow404: true,
    });

    if (existing.ok) {
      await api('PUT', `/api/v1/provisioning/alert-rules/${rule.uid}`, rule);
      results.push(`${rule.uid}: updated`);
    } else {
      await api('POST', '/api/v1/provisioning/alert-rules', rule);
      results.push(`${rule.uid}: created`);
    }
  }

  return results;
}

async function main() {
  if (WRITE_ONLY) {
    writeArtifact();
    return;
  }

  if (!TOKEN) {
    throw new Error('GRAFANA_TOKEN is required (a Grafana service account token).');
  }

  console.log(`target: ${GRAFANA_URL}`);

  const { prometheus, loki, replacements } = await findDatasources();
  console.log(`metrics datasource: ${prometheus.name} (${prometheus.uid})`);
  console.log(`logs datasource:    ${loki.name} (${loki.uid})`);

  const folder = await ensureFolder();
  console.log(`folder:             ${folder.title} (${folder.uid})`);
  replacements.__FOLDER_UID__ = folder.uid;

  const contactPoint = await findOnCallContactPoint();
  if (!contactPoint) {
    console.warn(`WARNING: ${CONTACT_POINT_HINT}`);
  } else {
    console.log(`contact point:      ${contactPoint.name} (${contactPoint.type})`);
    console.log(`routing:            ${await ensureRoute(contactPoint.name)}`);
  }

  console.log(`\n${DRY_RUN ? 'plan' : 'applying'} ${DEFS.length} rules:`);
  for (const line of await upsertRules(replacements)) {
    console.log(`  ${line}`);
  }

  if (!DRY_RUN) {
    const { body } = await api('GET', '/api/v1/provisioning/alert-rules');
    const ours = body.filter((rule) => rule.labels && rule.labels.team === 'jwt-pizza');
    console.log(`\nverified ${ours.length} rules in Grafana:`);
    for (const rule of ours) {
      console.log(`  ${rule.uid}  for=${rule.for}  paused=${rule.isPaused}`);
    }
  }
}

main().catch((err) => {
  console.error(`[alerts] failed: ${err.message}`);
  process.exit(1);
});
