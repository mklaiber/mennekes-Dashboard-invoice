'use strict';

/**
 * Leistungs-Messwerte fuer die Ladekurve.
 *
 * Der Connector meldet den Zustand alle paar Sekunden. Abgelegt wird davon nur
 * etwa alle 30 s und nur waehrend geladen wird: eine 12-Stunden-Ladung ergibt
 * rund 1.400 Zeilen, ein Jahr mit taeglichem Laden bleibt im einstelligen
 * Megabyte-Bereich.
 */

const { db } = require('../db');

/** Mindestabstand zwischen zwei abgelegten Messwerten. */
const MIN_INTERVAL_MS = 30 * 1000;
/** Messwerte werden so lange aufbewahrt wie die Vorgaenge (siehe pruneOlderThan). */
const RETENTION_DAYS = 400;
/** Obergrenze der Punkte, die eine Kurve ausliefert. */
const MAX_POINTS = 400;

let lastWriteMs = 0;
let lastPruneMs = 0;

/** Nur fuer Tests. */
function resetThrottle() {
  lastWriteMs = 0;
  lastPruneMs = 0;
}

/**
 * Legt den Zustand ab, falls geladen wird und der Mindestabstand vergangen ist.
 * @param {{powerKw?:number, currentA?:number|null, energySessionKwh?:number|null}} state
 * @param {number} [nowMs]
 * @returns {boolean} ob ein Messwert geschrieben wurde
 */
function record(state, nowMs = Date.now()) {
  const power = Number(state && state.powerKw);
  if (!Number.isFinite(power) || power <= 0) return false;
  if (nowMs - lastWriteMs < MIN_INTERVAL_MS) return false;
  lastWriteMs = nowMs;

  const number = (value) => (Number.isFinite(Number(value)) && value !== null ? Number(value) : null);
  db().prepare(`INSERT OR REPLACE INTO power_samples (ts, power_kw, current_a, energy_kwh) VALUES (?, ?, ?, ?)`)
    .run(new Date(nowMs).toISOString(), power, number(state.currentA), number(state.energySessionKwh));

  // Alte Messwerte hoechstens einmal pro Stunde wegraeumen.
  if (nowMs - lastPruneMs > 60 * 60 * 1000) {
    lastPruneMs = nowMs;
    db().prepare(`DELETE FROM power_samples WHERE ts < ?`)
      .run(new Date(nowMs - RETENTION_DAYS * 86400 * 1000).toISOString());
  }
  return true;
}

/**
 * Messwerte im Zeitraum [from, to], hoechstens MAX_POINTS.
 * Bei mehr Zeilen wird gleichmaessig ausgeduennt, Anfang und Ende bleiben.
 * @param {Date|string} from
 * @param {Date|string} to
 * @returns {Array<{ts:string, powerKw:number, currentA:number|null, energyKwh:number|null}>}
 */
function range(from, to) {
  const rows = db().prepare(`
    SELECT ts, power_kw AS powerKw, current_a AS currentA, energy_kwh AS energyKwh
      FROM power_samples WHERE ts >= ? AND ts <= ? ORDER BY ts
  `).all(new Date(from).toISOString(), new Date(to).toISOString());
  if (rows.length <= MAX_POINTS) return rows;

  const step = (rows.length - 1) / (MAX_POINTS - 1);
  const out = [];
  for (let i = 0; i < MAX_POINTS; i += 1) out.push(rows[Math.round(i * step)]);
  return out;
}

module.exports = { record, range, resetThrottle, MIN_INTERVAL_MS, MAX_POINTS };
