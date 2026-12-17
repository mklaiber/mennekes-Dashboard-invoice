'use strict';

/**
 * Doppelte Ladevorgaenge: derselbe Vorgang kam mehrfach an (gleicher Beginn,
 * andere ID, kumulierte Energie) und wurde in der Abrechnung mehrfach gezaehlt.
 * Dezember 2026: dreimal ca. 51,75 kWh mit Beginn 16.12. 19:16 statt einmal.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/db');
const { MIGRATIONS } = require('../src/db/schema');
const chargingSessions = require('../src/repositories/chargingSessionRepository');

const CARD = 'a4e5f4ef';
const T = '2026-12-17T07:00:00.000Z';

let dir;
let file;

beforeEach(() => {
  database.close();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallbox-dup-'));
  file = path.join(dir, 'wallbox.sqlite');
});

afterEach(() => {
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function insert(db, id, start, end, kwh, rfid = CARD) {
  db.prepare(`INSERT INTO charging_sessions (id, start_at, end_at, duration_seconds, energy_kwh, rfid, received_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, start, end, Math.round((new Date(end) - new Date(start)) / 1000), kwh, rfid, T);
}

describe('Migration 6: doppelte Vorgaenge zusammenfuehren', () => {
  function seed() {
    const db = new Database(file);
    db.exec(`CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const m of MIGRATIONS.filter((x) => x.version <= 5)) {
      db.exec(m.up);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(m.version, m.name, T);
    }
    // Der Fall aus dem Dezember-Beleg: drei Meldungen derselben Ladung
    insert(db, 'a', '2026-12-16T18:16:03.000Z', '2026-12-16T23:01:00.000Z', 51.745);
    insert(db, 'b', '2026-12-16T18:16:05.000Z', '2026-12-17T06:12:00.000Z', 51.758);
    insert(db, 'c', '2026-12-16T18:16:04.000Z', '2026-12-17T05:53:00.000Z', 51.755);
    // Ein echter, anderer Vorgang derselben Karte und einer einer anderen Karte zur selben Zeit
    insert(db, 'd', '2026-12-18T18:00:00.000Z', '2026-12-18T20:00:00.000Z', 10);
    insert(db, 'e', '2026-12-16T18:16:04.000Z', '2026-12-16T20:00:00.000Z', 7, 'andere-karte');
    db.close();
  }

  it('macht aus den drei Meldungen einen Vorgang und laesst die anderen unberuehrt', () => {
    seed();
    const db = database.open(file);

    const rows = db.prepare('SELECT id, start_at, end_at, energy_kwh FROM charging_sessions ORDER BY start_at, id').all();
    expect(rows.map((r) => r.id).sort()).toEqual(['b', 'd', 'e']);
    const merged = rows.find((r) => r.id === 'b');
    expect(merged).toMatchObject({
      start_at: '2026-12-16T18:16:03.000Z',
      end_at: '2026-12-17T06:12:00.000Z',
      energy_kwh: 51.758,
    });
    expect(db.prepare("SELECT energy_kwh FROM charging_sessions WHERE id = 'd'").get().energy_kwh).toBe(10);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('laeuft nur einmal', () => {
    seed();
    database.open(file);
    database.close();
    const db = database.open(file);
    expect(database.migrate(db)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM charging_sessions').get().n).toBe(3);
  });
});

describe('upsertMany: derselbe Vorgang unter anderer ID', () => {
  const session = (id, start, end, kwh) => ({
    id, start: new Date(start), end: new Date(end), durationSeconds: (new Date(end) - new Date(start)) / 1000,
    energyKwh: kwh, rfid: CARD,
  });

  beforeEach(() => { database.open(file); });

  it('schreibt den vorhandenen Vorgang fort statt einen zweiten anzulegen', () => {
    chargingSessions.upsertMany([session('x1', '2026-12-16T18:16:03Z', '2026-12-16T23:01:00Z', 51.745)]);
    const r = chargingSessions.upsertMany([
      session('x2', '2026-12-16T18:16:05Z', '2026-12-17T06:12:00Z', 51.758),
      session('x3', '2026-12-16T18:16:04Z', '2026-12-17T05:53:00Z', 51.755),
    ]);

    const all = chargingSessions.findInRange(new Date('2026-12-01'), new Date('2027-01-01'));
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe('x1');
    expect(all[0].energyKwh).toBe(51.758);
    expect(all[0].end.toISOString()).toBe('2026-12-17T06:12:00.000Z');
    expect(r).toMatchObject({ inserted: 0, updated: 2 });
  });

  it('haelt zwei echte Vorgaenge mit mehr als einer Minute Abstand auseinander', () => {
    chargingSessions.upsertMany([session('y1', '2026-12-16T18:00:00Z', '2026-12-16T18:05:00Z', 0.5)]);
    chargingSessions.upsertMany([session('y2', '2026-12-16T18:08:00Z', '2026-12-16T20:00:00Z', 12)]);

    expect(chargingSessions.count()).toBe(2);
  });
});
