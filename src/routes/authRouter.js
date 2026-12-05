const express = require('express');
const jwt = require('jsonwebtoken');
const config = require('../config.js');
const { asyncHandler } = require('../endpointHelper.js');
const { DB, Role } = require('../database/database.js');
const metrics = require('../metrics.js');

const authRouter = express.Router();

// Process-local login throttle. The service runs as a single ECS task, so a
// Map is enough to stop online password guessing without adding a dependency.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const loginFailures = new Map();

function loginThrottle(req, res, next) {
  const email = String((req.body && req.body.email) || '').toLowerCase();
  const key = `${req.ip}|${email}`;
  const now = Date.now();
  const entry = loginFailures.get(key);

  if (entry && now - entry.first < LOGIN_WINDOW_MS) {
    if (entry.count >= LOGIN_MAX_FAILURES) {
      return res.status(429).json({ message: 'too many login attempts, try again later' });
    }
  } else if (entry) {
    loginFailures.delete(key);
  }

  if (loginFailures.size > 10000) loginFailures.clear();
  req.loginKey = key;
  next();
}

function recordLoginFailure(req) {
  if (!req.loginKey) return;
  const entry = loginFailures.get(req.loginKey);
  if (entry) entry.count += 1;
  else loginFailures.set(req.loginKey, { count: 1, first: Date.now() });
}

function clearLoginFailures(req) {
  if (req.loginKey) loginFailures.delete(req.loginKey);
}

authRouter.docs = [
  {
    method: 'POST',
    path: '/api/auth',
    description: 'Register a new user',
    example: `curl -X POST localhost:3000/api/auth -d '{"name":"pizza diner", "email":"d@jwt.com", "password":"diner"}' -H 'Content-Type: application/json'`,
    response: { user: { id: 2, name: 'pizza diner', email: 'd@jwt.com', roles: [{ role: 'diner' }] }, token: 'tttttt' },
  },
  {
    method: 'PUT',
    path: '/api/auth',
    description: 'Login existing user',
    example: `curl -X PUT localhost:3000/api/auth -d '{"email":"a@jwt.com", "password":"admin"}' -H 'Content-Type: application/json'`,
    response: { user: { id: 1, name: '常用名字', email: 'a@jwt.com', roles: [{ role: 'admin' }] }, token: 'tttttt' },
  },
  {
    method: 'DELETE',
    path: '/api/auth',
    requiresAuth: true,
    description: 'Logout a user',
    example: `curl -X DELETE localhost:3000/api/auth -H 'Authorization: Bearer tttttt'`,
    response: { message: 'logout successful' },
  },
];

async function setAuthUser(req, res, next) {
  const token = readAuthToken(req);
  if (token) {
    try {
      if (await DB.isLoggedIn(token)) {
        // Check the database to make sure the token is valid.
        req.user = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
        req.user.isRole = (role) => !!req.user.roles.find((r) => r.role === role);
      }
    } catch {
      req.user = null;
    }
  }
  next();
}

// Authenticate token
authRouter.authenticateToken = (req, res, next) => {
  if (!req.user) {
    return res.status(401).send({ message: 'unauthorized' });
  }
  next();
};

// register
authRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ message: 'name, email, and password are required' });
    }
    const user = await DB.addUser({ name, email, password, roles: [{ role: Role.Diner }] });
    const auth = await setAuth(user);
    res.json({ user: user, token: auth });
  })
);

// login
authRouter.put(
  '/',
  loginThrottle,
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    let user;
    try {
      user = await DB.getUser(email, password);
    } catch (err) {
      metrics.authAttempt(false);
      recordLoginFailure(req);
      throw err;
    }
    clearLoginFailures(req);
    const auth = await setAuth(user);
    metrics.authAttempt(true);
    res.json({ user: user, token: auth });
  })
);

// logout
authRouter.delete(
  '/',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    await clearAuth(req);
    res.json({ message: 'logout successful' });
  })
);

async function setAuth(user) {
  const token = jwt.sign(user, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
  await DB.loginUser(user.id, token);
  return token;
}

async function clearAuth(req) {
  const token = readAuthToken(req);
  if (token) {
    await DB.logoutUser(token);
  }
}

function readAuthToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader) {
    return authHeader.split(' ')[1];
  }
  return null;
}

module.exports = { authRouter, setAuthUser, setAuth };
