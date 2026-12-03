#!/usr/bin/env node
/**
 * Generates realistic JWT Pizza traffic.
 *
 * Two modes:
 *   - fixed iterations (used for the logging deliverable)
 *   - continuous (used during the chaos testing window so the alert rules have
 *     something to fire on)
 *
 * Usage:
 *   node scripts/simulate-traffic.js [baseUrl] [iterations] [pauseMs]
 *   node scripts/simulate-traffic.js --duration 420 --interval 30
 *   node scripts/simulate-traffic.js --duration 10 --interval 15 --pizzas 20
 *
 * Flags:
 *   --duration <minutes>   keep running for this long (default: use iterations)
 *   --interval <seconds>   pause between iterations (default: 30 in continuous mode)
 *   --pizzas <count>       pizzas per order (20+ stresses the factory)
 *   --bad-logins           also send a failed login each iteration
 */

const DEFAULT_BASE_URL = 'https://pizza-service.pizzeriaaaronearl.click';
const TRAFFIC_EMAIL = process.env.TRAFFIC_EMAIL || 'traffic@jwt.com';
const TRAFFIC_PASSWORD = process.env.TRAFFIC_PASSWORD || 'traffic-password';

const argv = process.argv.slice(2);
const positional = [];
const flags = {};

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg.startsWith('--')) {
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[name] = true;
    } else {
      flags[name] = next;
      i++;
    }
  } else {
    positional.push(arg);
  }
}

const baseUrl = (positional[0] || DEFAULT_BASE_URL).replace(/\/+$/, '');
const durationMinutes = flags.duration === undefined ? null : Number(flags.duration);
const continuous = Number.isFinite(durationMinutes);
const iterations = continuous ? Infinity : Number(positional[1] || 5);
const pauseMs = Number(
  flags.interval !== undefined
    ? Number(flags.interval) * 1000
    : positional[2] || (continuous ? 30_000 : 750)
);
const pizzasPerOrder = Math.max(1, Number(flags.pizzas || 1));
const badLogins = Boolean(flags['bad-logins']);

const deadline = continuous ? Date.now() + durationMinutes * 60_000 : Infinity;

function log(message) {
  console.log(`[traffic ${new Date().toISOString()}] ${message}`);
}

async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // keep the raw text
  }

  if (process.env.TRAFFIC_VERBOSE) {
    console.log(`  ${method} ${path} -> ${response.status}`);
  }
  return { status: response.status, body: parsed };
}

async function ensureTrafficUser() {
  let login = await call('PUT', '/api/auth', {
    body: { email: TRAFFIC_EMAIL, password: TRAFFIC_PASSWORD },
  });
  if (login.status === 200 && login.body && login.body.token) {
    log(`using existing traffic account ${TRAFFIC_EMAIL}`);
    return TRAFFIC_EMAIL;
  }

  const register = await call('POST', '/api/auth', {
    body: { name: 'Traffic Diner', email: TRAFFIC_EMAIL, password: TRAFFIC_PASSWORD },
  });
  if (register.status === 200 && register.body && register.body.token) {
    log(`created traffic account ${TRAFFIC_EMAIL}`);
    return TRAFFIC_EMAIL;
  }

  // The address exists but the password is different (for example an older
  // run). Fall back to a unique account rather than failing the whole run.
  const email = `traffic-${Date.now()}@jwt.com`;
  await call('POST', '/api/auth', {
    body: { name: 'Traffic Diner', email, password: TRAFFIC_PASSWORD },
  });
  log(`traffic account address taken, using ${email}`);
  return email;
}

async function pickFranchiseAndStore() {
  const { body } = await call('GET', '/api/franchise?page=0&limit=5&name=*');
  const franchises = (body && body.franchises) || [];
  for (const franchise of franchises) {
    if (franchise.stores && franchise.stores.length > 0) {
      return { franchiseId: franchise.id, storeId: franchise.stores[0].id };
    }
  }
  return null;
}

async function runIteration(index, email) {
  // Log in; this is the request most likely to be affected by auth problems.
  const login = await call('PUT', '/api/auth', {
    body: { email, password: TRAFFIC_PASSWORD },
  });
  const token = (login.body && login.body.token) || null;

  if (!token) {
    log(`iteration ${index}: login failed with ${login.status}`);
    return;
  }

  if (badLogins) {
    // A failed login produces a 4xx and an unhandledError log entry.
    await call('PUT', '/api/auth', { body: { email, password: 'definitely-not-the-password' } });
  }

  await call('GET', '/api/user/me', { token });
  await call('GET', '/api/order', { token });

  const menu = await call('GET', '/api/order/menu');
  const location = await pickFranchiseAndStore();

  if (location && Array.isArray(menu.body) && menu.body.length > 0) {
    const items = [];
    for (let i = 0; i < pizzasPerOrder; i++) {
      const item = menu.body[(index + i) % menu.body.length];
      items.push({ menuId: item.id, description: item.title, price: item.price });
    }

    const order = await call('POST', '/api/order', {
      token,
      body: { franchiseId: location.franchiseId, storeId: location.storeId, items },
    });
    log(
      `iteration ${index}: ordered ${items.length} pizza(s) -> ${order.status}` +
        (order.status === 200 ? '' : ` ${JSON.stringify(order.body).slice(0, 160)}`)
    );
  }

  // Occasional client error so the dashboard has a 4xx series.
  await call('GET', '/api/user/me');

  await call('DELETE', '/api/auth', { token });
}

async function main() {
  log(`target: ${baseUrl}`);
  log(
    continuous
      ? `mode: continuous for ${durationMinutes} minute(s), ${pauseMs / 1000}s between iterations, ${pizzasPerOrder} pizza(s) per order`
      : `mode: ${iterations} iteration(s), ${pauseMs}ms between iterations, ${pizzasPerOrder} pizza(s) per order`
  );

  let health = await call('GET', '/');
  for (let attempt = 2; attempt > 0 && health.status !== 200; attempt--) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    health = await call('GET', '/');
  }
  if (health.status !== 200) {
    // Do not bail out: an unhealthy service is exactly when traffic (and the
    // 5xx it produces) is most useful.
    log(`warning: health check returned ${health.status}; continuing anyway`);
  }

  const email = await ensureTrafficUser();

  let index = 0;
  while (index < iterations && Date.now() < deadline) {
    index++;
    try {
      await runIteration(index, email);
    } catch (err) {
      // Keep going: a single failed iteration is data, not a reason to stop.
      log(`iteration ${index}: error ${err.message}`);
    }

    if (index < iterations && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }

  log(`done after ${index} iteration(s)`);
}

main().catch((err) => {
  console.error(`[traffic] failed: ${err.message}`);
  process.exit(1);
});
