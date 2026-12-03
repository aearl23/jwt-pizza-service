const request = require('supertest');
const app = require('../src/service');
const { chaosState } = require('../src/chaos');

const ADMIN = { email: 'a@jwt.com', password: 'admin' };

async function adminToken() {
  const res = await request(app).put('/api/auth').send(ADMIN);
  return res.body.token;
}

function resetChaos() {
  chaosState.latencyMs = 0;
  chaosState.failRate = 0;
  chaosState.expiresAt = 0;
  chaosState.reason = '';
}

describe('Chaos injection', () => {
  beforeEach(resetChaos);
  afterEach(resetChaos);

  test('chaos state is admin only', async () => {
    const anonymous = await request(app).get('/api/chaos');
    expect(anonymous.status).toBe(401);

    const token = await adminToken();
    const diner = await request(app)
      .post('/api/auth')
      .send({ name: 'Chaos Diner', email: `chaos-${Date.now()}@jwt.com`, password: 'chaos' });
    expect(diner.status).toBe(200);

    const forbidden = await request(app)
      .get('/api/chaos')
      .set('Authorization', `Bearer ${diner.body.token}`);
    expect(forbidden.status).toBe(403);

    const allowed = await request(app).get('/api/chaos').set('Authorization', `Bearer ${token}`);
    expect(allowed.status).toBe(200);
    expect(allowed.body.active).toBe(false);
  });

  test('injected failures are returned until the chaos is cleared', async () => {
    const token = await adminToken();

    const started = await request(app)
      .post('/api/chaos')
      .set('Authorization', `Bearer ${token}`)
      .send({ failRate: 1, durationMinutes: 1, reason: 'unit test' });
    expect(started.status).toBe(201);
    expect(started.body.active).toBe(true);
    expect(started.body.failRate).toBe(1);

    const failed = await request(app).get('/api/order/menu');
    expect(failed.status).toBe(503);
    expect(failed.body.message).toBe('chaos injected failure');

    const cleared = await request(app)
      .delete('/api/chaos')
      .set('Authorization', `Bearer ${token}`);
    expect(cleared.status).toBe(200);
    expect(cleared.body.active).toBe(false);

    const healthy = await request(app).get('/api/order/menu');
    expect(healthy.status).toBe(200);
  });

  test('chaos expires on its own', async () => {
    const token = await adminToken();

    await request(app)
      .post('/api/chaos')
      .set('Authorization', `Bearer ${token}`)
      .send({ failRate: 1, durationMinutes: 1 });

    expect((await request(app).get('/api/order/menu')).status).toBe(503);

    // Pretend the window elapsed.
    chaosState.expiresAt = Date.now() - 1;

    expect((await request(app).get('/api/order/menu')).status).toBe(200);
  });

  test('requires at least one injected behaviour', async () => {
    const token = await adminToken();
    const res = await request(app)
      .post('/api/chaos')
      .set('Authorization', `Bearer ${token}`)
      .send({ durationMinutes: 1 });

    expect(res.status).toBe(400);
    expect(chaosState.expiresAt).toBe(0);
  });

  test('clamps an over-long window to the maximum', async () => {
    const token = await adminToken();
    const res = await request(app)
      .post('/api/chaos')
      .set('Authorization', `Bearer ${token}`)
      .send({ latencyMs: 1, durationMinutes: 1000 });

    expect(res.status).toBe(201);
    const remainingMinutes = (new Date(res.body.expiresAt).getTime() - Date.now()) / 60_000;
    expect(remainingMinutes).toBeLessThanOrEqual(30);
  });
});
