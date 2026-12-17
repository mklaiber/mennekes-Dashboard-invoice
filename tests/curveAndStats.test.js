'use strict';

/**
 * Ladekurve (abgelegte Messwerte) und Kennzahlen fuer Home Assistant.
 */

jest.mock('puppeteer', () => ({
  launch: jest.fn(async () => ({
    newPage: jest.fn(async () => ({
      setContent: jest.fn(async () => undefined), evaluate: jest.fn(async () => undefined),
      pdf: jest.fn(async () => Buffer.from('%PDF')), close: jest.fn(async () => undefined),
    })),
    close: jest.fn(async () => undefined), connected: true,
  })),
}));

const request = require('supertest');
const config = require('../src/config');
const { createApp } = require('../src/app');
const chargingSessions = require('../src/repositories/chargingSessionRepository');
const powerSamples = require('../src/repositories/powerSampleRepository');
const haStats = require('../src/services/haStats');
const LiveFeed = require('../src/services/liveFeed');
const { db } = require('../src/db');
const { resetDatabase, createUser, login } = require('./helpers/testDb');
const fixtures = require('./fixtures/wallbox');

const TOKEN = 'connector-token-fuer-die-tests';
let app;
let liveFeed;

function build() {
  config.connector.mode = 'connector';
  config.connector.token = TOKEN;
  liveFeed = new LiveFeed({ pushOnly: true, pollIntervalMs: 60000 });
  ({ app } = createApp({ mennekesClient: {
    getLiveStatus: jest.fn(), getChargingSessions: jest.fn(), ping: jest.fn(),
  }, liveFeed }));
}

beforeEach(() => {
  resetDatabase();
  powerSamples.resetThrottle();
  haStats.resetCache();
  build();
});

afterEach(() => {
  if (liveFeed) liveFeed.shutdown();
  config.connector.mode = 'direct';
  config.connector.token = undefined;
});

describe('powerSampleRepository', () => {
  it('legt nur waehrend des Ladens ab und drosselt auf 30 s', () => {
    const t0 = Date.parse('2026-12-20T10:00:00Z');
    expect(powerSamples.record({ powerKw: 0 }, t0)).toBe(false);
    expect(powerSamples.record({ powerKw: 7.4, currentA: 10, energySessionKwh: 1 }, t0)).toBe(true);
    expect(powerSamples.record({ powerKw: 7.4 }, t0 + 10000)).toBe(false);
    expect(powerSamples.record({ powerKw: 7.2 }, t0 + 31000)).toBe(true);
    expect(powerSamples.range(new Date(t0 - 1000), new Date(t0 + 60000))).toHaveLength(2);
  });

  it('duennt grosse Bereiche auf hoechstens MAX_POINTS aus und behaelt Anfang und Ende', () => {
    const insert = db().prepare('INSERT INTO power_samples (ts, power_kw) VALUES (?, ?)');
    const t0 = Date.parse('2026-12-20T10:00:00Z');
    for (let i = 0; i < 1500; i += 1) insert.run(new Date(t0 + i * 30000).toISOString(), 5 + (i % 3));
    const rows = powerSamples.range(new Date(t0), new Date(t0 + 1500 * 30000));
    expect(rows).toHaveLength(powerSamples.MAX_POINTS);
    expect(rows[0].ts).toBe(new Date(t0).toISOString());
    expect(rows[rows.length - 1].ts).toBe(new Date(t0 + 1499 * 30000).toISOString());
  });
});

describe('GET /api/sessions/:id/curve', () => {
  it('verlangt eine Anmeldung', async () => {
    await request(app).get('/api/sessions/x/curve').expect(401);
  });

  it('liefert die Punkte eines Vorgangs als Sekunden seit Beginn', async () => {
    chargingSessions.upsertMany([{
      id: 's:1', start: new Date('2026-12-20T10:00:00Z'), end: new Date('2026-12-20T11:00:00Z'),
      durationSeconds: 3600, energyKwh: 7, rfid: 'abc',
    }]);
    const insert = db().prepare('INSERT INTO power_samples (ts, power_kw) VALUES (?, ?)');
    insert.run('2026-12-20T10:00:30.000Z', 6.5);
    insert.run('2026-12-20T10:30:00.000Z', 7.0);
    insert.run('2026-12-20T13:00:00.000Z', 9.9); // gehoert nicht dazu

    await createUser();
    const { agent } = await login(request, app);
    const response = await agent.get(`/api/sessions/${encodeURIComponent('s:1')}/curve`).expect(200);

    expect(response.body.points).toEqual([{ t: 30, kw: 6.5 }, { t: 1800, kw: 7 }]);
    expect(response.body.energyKwh).toBe(7);
  });

  it('antwortet 404 bei unbekanntem Vorgang', async () => {
    await createUser();
    const { agent } = await login(request, app);
    await agent.get('/api/sessions/gibt-es-nicht/curve').expect(404);
  });
});

describe('POST /api/ingest/status: Messwerte und Kennzahlen', () => {
  it('legt beim Laden einen Messwert ab und liefert Monatskennzahlen in der Antwort', async () => {
    const now = new Date();
    chargingSessions.upsertMany([{
      id: 'm1', start: new Date(now.getTime() - 3 * 3600 * 1000), end: new Date(now.getTime() - 3600 * 1000),
      durationSeconds: 7200, energyKwh: 12.5, rfid: 'abc',
    }]);

    const response = await request(app).post('/api/ingest/status')
      .set({ Authorization: `Bearer ${TOKEN}` })
      .send({ status: fixtures.statusCharging }).expect(200);

    expect(db().prepare('SELECT COUNT(*) AS n FROM power_samples').get().n).toBe(1);
    expect(response.body.normalized).toMatchObject({
      status: 'charging',
      lastSessionEnergyKwh: 12.5,
      lastSessionDurationMin: 120,
    });
    expect(response.body.normalized.monthSessions + response.body.normalized.previousMonthEnergyKwh).toBeGreaterThan(0);
  });
});
