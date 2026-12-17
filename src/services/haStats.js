'use strict';

/**
 * Kennzahlen fuer Home Assistant.
 *
 * Der Connector reicht die Antwort auf /api/ingest/status unveraendert an
 * Home Assistant weiter (MQTT). Hier kommen deshalb die Werte dazu, die nur
 * der Server kennt: Monatssummen und der letzte Ladevorgang.
 *
 * Es entsteht KEIN neuer Zugang: die Werte reisen in der ohnehin
 * token-geschuetzten Antwort des Connectors, es gibt keinen zusaetzlichen
 * Endpunkt und nichts, was Home Assistant oder jemand anderes abfragen koennte.
 * Preise, Namen der Ladekarten und Rohdaten verlassen den Server nicht
 * ueber das hinaus, was der Status ohnehin schon enthaelt.
 */

const { buildReportForMonth } = require('./reportService');
const { partsInZone } = require('../utils/dates');
const settingsStore = require('../repositories/settingsRepository');
const config = require('../config');

const CACHE_MS = 30 * 1000;
let cache = { at: 0, key: '', value: null };

/** Nur fuer Tests. */
function resetCache() {
  cache = { at: 0, key: '', value: null };
}

const round = (value, digits) => {
  const f = 10 ** digits;
  return Math.round((Number(value) || 0) * f) / f;
};

/**
 * @param {Date} [now]
 * @returns {Promise<object>} flache Felder, die dem Status beigemischt werden
 */
async function compute(now = new Date()) {
  const timezone = settingsStore.load().billing.timezone || config.billing.timezone;
  const { year, month } = partsInZone(now, timezone);
  const key = `${year}-${month}`;
  if (cache.value && cache.key === key && now.getTime() - cache.at < CACHE_MS) return cache.value;

  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear = month === 1 ? year - 1 : year;

  const [current, previous] = await Promise.all([
    buildReportForMonth({ year, month }),
    buildReportForMonth({ year: prevYear, month: prevMonth }),
  ]);

  const last = [...previous.rows, ...current.rows]
    .filter((row) => row.end)
    .sort((a, b) => new Date(a.end) - new Date(b.end))
    .pop();

  const value = {
    monthEnergyKwh: round(current.totals.energyKwh, 2),
    monthCost: round(current.totals.billableCost, 2),
    monthSessions: current.totals.sessionCount,
    previousMonthEnergyKwh: round(previous.totals.energyKwh, 2),
    previousMonthCost: round(previous.totals.billableCost, 2),
    lastSessionEnergyKwh: last ? round(last.energyKwh, 2) : null,
    lastSessionCost: last ? round(last.cost, 2) : null,
    lastSessionEnd: last ? new Date(last.end).toISOString() : null,
    lastSessionDurationMin: last ? Math.round(last.durationSeconds / 60) : null,
    lastSessionCard: last ? last.name : null,
  };
  cache = { at: now.getTime(), key, value };
  return value;
}

module.exports = { compute, resetCache };
