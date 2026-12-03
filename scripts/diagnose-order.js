#!/usr/bin/env node
/**
 * Places a single order and prints everything needed to diagnose a failure.
 *
 * Usage:
 *   node scripts/diagnose-order.js
 *   BASE_URL=https://... node scripts/diagnose-order.js
 *
 * The order response includes `followLinkToEndChaos` when the factory is in a
 * chaos state. That link is the fastest route to the remedy.
 */

const baseUrl = (process.env.BASE_URL || 'https://pizza-service.pizzeriaaaronearl.click').replace(/\/+$/, '');
const email = process.env.DINER_EMAIL || 'traffic@jwt.com';
const password = process.env.DINER_PASSWORD || 'traffic-password';

async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  const started = Date.now();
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
    // keep raw text
  }
  return { status: response.status, ms: Date.now() - started, body: parsed };
}

async function main() {
  console.log(`target: ${baseUrl}\n`);

  // 1. Health
  const health = await call('GET', '/');
  console.log(`GET /                        -> ${health.status} (${health.ms}ms)`);
  console.log(`  version: ${health.body && health.body.version}`);

  // 2. Log in (register the diner once if needed)
  let login = await call('PUT', '/api/auth', { body: { email, password } });
  if (login.status !== 200) {
    await call('POST', '/api/auth', { body: { name: 'Diagnose Diner', email, password } });
    login = await call('PUT', '/api/auth', { body: { email, password } });
  }
  console.log(`PUT /api/auth                -> ${login.status} (${login.ms}ms)`);
  const token = login.body && login.body.token;
  if (!token) {
    console.error('\nCannot authenticate, stopping here.');
    process.exit(1);
  }

  // 3. Menu
  const menu = await call('GET', '/api/order/menu');
  console.log(`GET /api/order/menu          -> ${menu.status} (${menu.ms}ms, ${Array.isArray(menu.body) ? menu.body.length : 0} items)`);

  // 4. Triggers a database query as well as a factory call
  const franchises = await call('GET', '/api/franchise?page=0&limit=5&name=*');
  let location = null;
  for (const franchise of (franchises.body && franchises.body.franchises) || []) {
    if (franchise.stores && franchise.stores.length > 0) {
      location = { franchiseId: franchise.id, storeId: franchise.stores[0].id };
      break;
    }
  }
  console.log(`GET /api/franchise           -> ${franchises.status} (${franchises.ms}ms)`);

  if (!location || !Array.isArray(menu.body) || menu.body.length === 0) {
    console.error('\nNo store or no menu items; cannot place an order.');
    process.exit(1);
  }

  const item = menu.body[0];

  // 5. Place the order. This is the request that reveals factory chaos.
  const order = await call('POST', '/api/order', {
    token,
    body: {
      franchiseId: location.franchiseId,
      storeId: location.storeId,
      items: [{ menuId: item.id, description: item.title, price: item.price }],
    },
  });

  console.log(`\nPOST /api/order              -> ${order.status} (${order.ms}ms)`);
  console.log(JSON.stringify(order.body, null, 2));

  if (order.status !== 200) {
    const link = order.body && order.body.followLinkToEndChaos;
    console.log('\n=== DIAGNOSIS ===');
    console.log(`status: ${order.status}`);
    if (link) {
      console.log(`followLinkToEndChaos: ${link}`);
      console.log('Open that link (or the factory vendor account) to end the chaos.');
    } else {
      console.log('No followLinkToEndChaos in the response. Check the logs dashboard');
      console.log('filtered on type=factory for the response body.');
    }
    process.exit(2);
  }

  console.log(`\nOrder succeeded. Pizza JWT: ${String(order.body.jwt).slice(0, 24)}...`);

  await call('DELETE', '/api/auth', { token });
}

main().catch((err) => {
  console.error(`[diagnose] failed: ${err.message}`);
  process.exit(1);
});
