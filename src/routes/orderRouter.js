const express = require('express');
const config = require('../config.js');
const { Role, DB } = require('../database/database.js');
const { authRouter } = require('./authRouter.js');
const { asyncHandler, StatusCodeError } = require('../endpointHelper.js');
const metrics = require('../metrics.js');
const logger = require('../logger.js');

const orderRouter = express.Router();

// Per-user order throttle. A diner has no reason to create more than a few
// orders a minute; the limit stops scripting abuse of the factory quota.
const ORDER_WINDOW_MS = 60 * 1000;
const ORDER_MAX_PER_WINDOW = 10;
const orderAttempts = new Map();

function orderThrottle(req, res, next) {
  const now = Date.now();
  const recent = (orderAttempts.get(req.user.id) || []).filter((t) => now - t < ORDER_WINDOW_MS);
  if (recent.length >= ORDER_MAX_PER_WINDOW) {
    return res.status(429).json({ message: 'too many orders, try again later' });
  }
  recent.push(now);
  orderAttempts.set(req.user.id, recent);
  if (orderAttempts.size > 10000) orderAttempts.clear();
  next();
}

orderRouter.docs = [
  {
    method: 'GET',
    path: '/api/order/menu',
    description: 'Get the pizza menu',
    example: `curl localhost:3000/api/order/menu`,
    response: [{ id: 1, title: 'Veggie', image: 'pizza1.png', price: 0.0038, description: 'A garden of delight' }],
  },
  {
    method: 'PUT',
    path: '/api/order/menu',
    requiresAuth: true,
    description: 'Add an item to the menu',
    example: `curl -X PUT localhost:3000/api/order/menu -H 'Content-Type: application/json' -d '{ "title":"Student", "description": "No topping, no sauce, just carbs", "image":"pizza9.png", "price": 0.0001 }'  -H 'Authorization: Bearer tttttt'`,
    response: [{ id: 1, title: 'Student', description: 'No topping, no sauce, just carbs', image: 'pizza9.png', price: 0.0001 }],
  },
  {
    method: 'GET',
    path: '/api/order',
    requiresAuth: true,
    description: 'Get the orders for the authenticated user',
    example: `curl -X GET localhost:3000/api/order  -H 'Authorization: Bearer tttttt'`,
    response: { dinerId: 4, orders: [{ id: 1, franchiseId: 1, storeId: 1, date: '2024-06-05T05:14:40.000Z', items: [{ id: 1, menuId: 1, description: 'Veggie', price: 0.05 }] }], page: 1 },
  },
  {
    method: 'POST',
    path: '/api/order',
    requiresAuth: true,
    description: 'Create a order for the authenticated user',
    example: `curl -X POST localhost:3000/api/order -H 'Content-Type: application/json' -d '{"franchiseId": 1, "storeId":1, "items":[{ "menuId": 1, "description": "Veggie", "price": 0.05 }]}'  -H 'Authorization: Bearer tttttt'`,
    response: { order: { franchiseId: 1, storeId: 1, items: [{ menuId: 1, description: 'Veggie', price: 0.05 }], id: 1 }, jwt: '1111111111' },
  },
];

// getMenu
orderRouter.get(
  '/menu',
  asyncHandler(async (req, res) => {
    res.send(await DB.getMenu());
  })
);

// addMenuItem
orderRouter.put(
  '/menu',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    if (!req.user.isRole(Role.Admin)) {
      throw new StatusCodeError('unable to add menu item', 403);
    }

    const addMenuItemReq = req.body;
    await DB.addMenuItem(addMenuItemReq);
    res.send(await DB.getMenu());
  })
);

// getOrders
orderRouter.get(
  '/',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    res.json(await DB.getOrders(req.user, req.query.page));
  })
);

// createOrder
orderRouter.post(
  '/',
  authRouter.authenticateToken,
  orderThrottle,
  asyncHandler(async (req, res) => {
    const orderReq = req.body || {};
    const requestedItems = Array.isArray(orderReq.items) ? orderReq.items : [];
    if (requestedItems.length === 0) {
      throw new StatusCodeError('order must contain at least one item', 400);
    }

    const franchiseId = Number(orderReq.franchiseId);
    const storeId = Number(orderReq.storeId);
    if (!Number.isInteger(franchiseId) || !Number.isInteger(storeId)) {
      throw new StatusCodeError('franchiseId and storeId are required', 400);
    }

    // Prices come from the menu, never from the client.
    const menu = await DB.getMenu();
    const items = requestedItems.map((item) => {
      const menuItem = menu.find((m) => m.id === Number(item.menuId));
      if (!menuItem) {
        throw new StatusCodeError(`unknown menu item ${item.menuId}`, 400);
      }
      return { menuId: menuItem.id, description: menuItem.title, price: menuItem.price };
    });

    const price = items.reduce((total, item) => total + Number(item.price), 0);
    if (!(price > 0)) {
      throw new StatusCodeError('order total must be greater than zero', 400);
    }

    const order = await DB.addDinerOrder(req.user, { franchiseId, storeId, items });
    const pizzaCount = items.length;

    const start = process.hrtime.bigint();
    const factoryUrl = `${config.factory.url}/api/order`;
    const factoryRequestBody = { diner: { id: req.user.id, name: req.user.name, email: req.user.email }, order };
    logger.factoryLogger({
      phase: 'request',
      method: 'POST',
      url: factoryUrl,
      requestBody: factoryRequestBody,
    });

    let r;
    try {
      r = await fetch(factoryUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${config.factory.apiKey}` },
        body: JSON.stringify(factoryRequestBody),
      });
    } catch (err) {
      logger.factoryLogger({
        phase: 'response',
        method: 'POST',
        url: factoryUrl,
        durationMs: elapsedMs(start),
        error: err.message,
      });
      metrics.pizzaPurchase({ success: false, latencyMs: elapsedMs(start), price: 0, count: pizzaCount });
      throw err;
    }
    const latencyMs = elapsedMs(start);
    const j = await r.json();

    logger.factoryLogger({
      phase: 'response',
      method: 'POST',
      url: factoryUrl,
      status: r.status,
      durationMs: latencyMs,
      responseBody: j,
    });

    metrics.pizzaPurchase({
      success: r.ok,
      latencyMs,
      price: r.ok ? price : 0,
      count: pizzaCount,
    });

    if (r.ok) {
      res.send({ order, followLinkToEndChaos: j.reportUrl, jwt: j.jwt });
    } else {
      res.status(500).send({ message: 'Failed to fulfill order at factory', followLinkToEndChaos: j.reportUrl });
    }
  })
);

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

module.exports = orderRouter;
