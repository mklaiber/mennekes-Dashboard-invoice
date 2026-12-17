'use strict';

/**
 * REST- und SSE-Endpunkte. Alles unterhalb von /api ist durch die Auth-Middleware
 * geschützt (siehe src/app.js) - hier gibt es keine öffentlichen Routen.
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const logger = require('../utils/logger');
const settingsStore = require('../repositories/settingsRepository');
const users = require('../repositories/userRepository');
const monthPurge = require('../services/monthPurge');
const { asyncHandler } = require('../middleware/errorHandler');
const { requireRole } = require('../middleware/auth');
const audit = require('../repositories/auditRepository');
const { buildReportForMonth, runMonthlyReport, listGeneratedFiles } = require('../services/reportService');
const { enrichWithIdentity } = require('../services/liveFeed');
const sessionSource = require('../services/sessionSource');
const chargingSessions = require('../repositories/chargingSessionRepository');
const powerSamples = require('../repositories/powerSampleRepository');
const { previousMonth } = require('../utils/dates');

/**
 * @param {object} deps
 * @param {import('../services/liveFeed')} deps.liveFeed
 * @param {import('../services/mennekesClient')} deps.mennekesClient
 * @returns {import('express').Router}
 */
function createApiRouter({ liveFeed, mennekesClient }) {
  const router = express.Router();

  /** Fehler mit HTTP-Status erzeugen. */
  const badRequest = (message) => Object.assign(new Error(message), { status: 400, code: 'bad_request' });

  /**
   * Validiert und normalisiert Jahr/Monat aus der Query.
   * Ohne Angabe wird der Vormonat genutzt.
   */
  function parsePeriod(query) {
    const settings = settingsStore.load();
    const timezone = settings.billing.timezone || config.billing.timezone;
    const fallback = previousMonth(new Date(), timezone);

    const year = query.year === undefined ? fallback.year : Number.parseInt(query.year, 10);
    const month = query.month === undefined ? fallback.month : Number.parseInt(query.month, 10);

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw badRequest(`Ungültiges Jahr: ${query.year}`);
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw badRequest(`Ungültiger Monat: ${query.month}`);
    }
    return { year, month };
  }

  // ---------------------------------------------------------------- Live-Daten

  /**
   * GET /api/live - SSE-Stream mit dem aktuellen Wallbox-Zustand.
   * Events: `status` (Zustandsobjekt) und `error` (Abfrage fehlgeschlagen).
   */
  router.get('/live', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Verhindert Response-Buffering in nginx - sonst kommt nichts beim Client an.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    // Kommentarzeile öffnet den Stream sofort.
    res.write(': connected\n\n');

    liveFeed.addSubscriber(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        // Verbindung ist weg - der close-Handler raeumt den Rest auf.
        clearInterval(heartbeat);
      }
    }, config.live.heartbeatMs);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    req.on('close', () => {
      clearInterval(heartbeat);
      liveFeed.removeSubscriber(res);
    });
  });

  /** GET /api/status - einmaliger Zustandsabruf (Polling-Fallback ohne SSE). */
  router.get('/status', asyncHandler(async (req, res) => {
    // Im Connector-Betrieb ist die Wallbox von hier aus nicht erreichbar -
    // ausgeliefert wird der zuletzt gelieferte Zustand.
    if (sessionSource.isConnectorMode()) {
      if (!liveFeed.lastState) {
        throw Object.assign(
          new Error('Der Connector hat noch keinen Zustand geliefert.'),
          { status: 503, code: 'connector_no_data' }
        );
      }
      return res.json(liveFeed.lastState);
    }

    const state = await mennekesClient.getLiveStatus();
    return res.json(enrichWithIdentity(state));
  }));

  // ---------------------------------------------------------------- Abrechnung

  /** GET /api/report?year=2026&month=3 - Report als JSON (Dashboard-Vorschau). */
  router.get('/report', asyncHandler(async (req, res) => {
    const { year, month } = parsePeriod(req.query);
    const report = await buildReportForMonth({ year, month, client: mennekesClient });
    res.json(report);
  }));

  /**
   * GET /api/sessions/:id/curve - Ladekurve eines Vorgangs.
   * Punkte als Sekunden seit Beginn und Leistung in kW. Leer, wenn fuer den
   * Zeitraum keine Messwerte vorliegen (aeltere Vorgaenge).
   */
  router.get('/sessions/:id/curve', asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    if (!id || id.length > 200) throw badRequest('Ungültige Vorgangs-ID.');

    const session = chargingSessions.findById(id);
    if (!session) {
      throw Object.assign(new Error('Ladevorgang nicht gefunden.'), { status: 404, code: 'not_found' });
    }

    const startMs = session.start.getTime();
    // Ohne Ende (laufender Vorgang) bis jetzt; sonst eine Minute Puffer.
    const endMs = (session.end ? session.end.getTime() : Date.now()) + 60 * 1000;
    const samples = powerSamples.range(new Date(startMs - 60 * 1000), new Date(endMs));

    res.json({
      id: session.id,
      start: session.start.toISOString(),
      end: session.end ? session.end.toISOString() : null,
      energyKwh: session.energyKwh,
      points: samples.map((sample) => ({
        t: Math.max(0, Math.round((new Date(sample.ts).getTime() - startMs) / 1000)),
        kw: sample.powerKw,
      })),
    });
  }));

  /**
   * POST /api/report/run - Abrechnung erzeugen.
   * Body: { year?, month?, sendMail?: boolean, to?: string[] }
   */
  const SCOPE_KINDS = new Set(['all', 'company', 'vehicle', 'unassigned']);

  /**
   * Liest den Geltungsbereich eines Berichts aus dem Request.
   * Unbekannte Angaben werden abgewiesen statt still auf "alles" zu fallen -
   * ein Tippfehler im Bereich duerfte sonst versehentlich den gesamten
   * Fuhrpark an eine einzelne Firma schicken.
   */
  function parseScope(raw) {
    if (!raw || !raw.kind) return { kind: 'all', id: null };
    if (!SCOPE_KINDS.has(raw.kind)) {
      throw Object.assign(new Error(`Unbekannter Geltungsbereich "${raw.kind}".`), {
        status: 400, code: 'bad_request',
      });
    }
    const needsId = raw.kind === 'company' || raw.kind === 'vehicle';
    const id = raw.id === undefined || raw.id === null ? null : Number.parseInt(raw.id, 10);
    if (needsId && (!Number.isInteger(id) || id < 1)) {
      throw Object.assign(new Error('Für diesen Geltungsbereich fehlt eine gültige ID.'), {
        status: 400, code: 'bad_request',
      });
    }
    return { kind: raw.kind, id: needsId ? id : null };
  }

  router.post('/report/run', requireRole('admin'), asyncHandler(async (req, res) => {
    const { year, month } = parsePeriod(req.body || {});
    const sendMail = req.body?.sendMail !== false;
    const to = Array.isArray(req.body?.to) && req.body.to.length > 0 ? req.body.to : undefined;
    const scope = parseScope(req.body?.scope);

    logger.info(
      `Manueller Report-Lauf angefordert: ${year}-${month}, Bereich ${scope.kind}`
      + `${scope.id ? ` #${scope.id}` : ''} (Mailversand: ${sendMail}).`
    );
    const result = await runMonthlyReport({
      year, month, sendMail, to, scope,
      client: mennekesClient,
      triggeredBy: `manual:${req.user.username}`,
    });

    audit.log({
      action: audit.ACTIONS.REPORT_RUN,
      user: req.user,
      detail: `${result.report.period.label}: ${result.report.totals.energyKwh} kWh, Versand ${sendMail ? 'ja' : 'nein'}`,
      ip: req.ip,
    });

    res.json({
      ok: true,
      scope: result.report.scope,
      period: result.report.period,
      totals: result.report.totals,
      files: {
        pdf: result.files.pdf.fileName,
        csvDetail: result.files.csvDetail.fileName,
        csvSummary: result.files.csvSummary.fileName,
      },
      mail: result.mail ? { messageId: result.mail.messageId, to: result.mail.to } : null,
    });
  }));

  // -------------------------------------------------------- Gefahrenbereich

  /** GET /api/data/current-month - was ein Loeschen jetzt betreffen wuerde. */
  router.get('/data/current-month', requireRole('admin'), asyncHandler(async (req, res) => {
    res.json(await monthPurge.preview({
      timezone: settingsStore.load().billing.timezone,
      outputDir: config.server.outputDir,
    }));
  }));

  /**
   * POST /api/data/current-month/purge - Daten des laufenden Monats loeschen.
   *
   * Jede Sicherung liegt HIER und nicht nur im Dialog: eine von Hand gebaute
   * Anfrage soll an denselben Huerden scheitern wie ein Klick.
   *   1. nur Administratoren (Rolle)
   *   2. der Monat, den der Dialog angezeigt hat, muss noch der laufende sein
   *   3. der Monatsname muss woertlich eingetippt sein
   *   4. das Passwort des angemeldeten Administrators muss stimmen - mit
   *      derselben Sperre nach Fehlversuchen wie beim Login, damit sich das
   *      Passwort hierueber nicht durchprobieren laesst
   */
  router.post('/data/current-month/purge', requireRole('admin'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const timezone = settingsStore.load().billing.timezone;
    const period = monthPurge.currentPeriod(timezone);

    // Wer den Dialog am 30. um 23:59 bestaetigt und um 00:00 absendet, soll
    // nicht versehentlich den neuen, leeren Monat loeschen - oder umgekehrt.
    if (body.period !== period.key) {
      throw Object.assign(
        new Error(`Der Monat hat inzwischen gewechselt (jetzt ${period.label}). Bitte die Seite neu laden.`),
        { status: 409, code: 'conflict' }
      );
    }
    if (String(body.confirmation || '').trim() !== period.label) {
      throw badRequest(`Zur Bestätigung bitte genau „${period.label}“ eintippen.`);
    }
    if (!body.password) throw badRequest('Bitte dein Passwort eingeben.');

    const auth = await users.authenticate(req.user.username, String(body.password));
    if (!auth.ok) {
      audit.log({
        action: audit.ACTIONS.DATA_PURGE_DENIED,
        user: req.user,
        detail: `${period.label}: ${auth.reason === 'locked' ? 'Konto gesperrt' : 'falsches Passwort'}`,
        ip: req.ip,
      });
      // Bewusst NICHT 401: fuer /api/-Pfade setzt requireAuth dann einen
      // WWW-Authenticate-Kopf, und der Browser oeffnete einen Anmeldedialog.
      throw Object.assign(
        new Error(auth.reason === 'locked'
          ? 'Zu viele Fehlversuche – dein Konto ist vorübergehend gesperrt.'
          : 'Das Passwort ist falsch. Es wurde nichts gelöscht.'),
        { status: auth.reason === 'locked' ? 423 : 403, code: auth.reason === 'locked' ? 'locked' : 'forbidden' }
      );
    }

    const result = await monthPurge.purgeCurrentMonth({ timezone, outputDir: config.server.outputDir });

    audit.log({
      action: audit.ACTIONS.DATA_PURGED,
      user: req.user,
      detail: `${result.period.label}: ${result.sessions} Ladevorgänge, `
        + `${result.reportRuns} Berichtsläufe, ${result.files} Dateien`,
      ip: req.ip,
    });

    res.json({ ok: true, ...result });
  }));

  /** GET /api/report/files - bereits erzeugte Dateien auflisten. */
  router.get('/report/files', asyncHandler(async (req, res) => {
    res.json({ files: await listGeneratedFiles() });
  }));

  /** GET /api/report/files/:name - erzeugte Datei herunterladen. */
  router.get('/report/files/:name', asyncHandler(async (req, res) => {
    const requested = req.params.name;

    // Path-Traversal-Schutz: nur der Basename und nur erwartete Endungen.
    if (path.basename(requested) !== requested || !/^[\w.-]+\.(pdf|csv)$/i.test(requested)) {
      throw badRequest('Ungültiger Dateiname.');
    }

    const filePath = path.join(config.server.outputDir, requested);
    // Zusätzliche Absicherung gegen Symlinks aus dem Ausgabeverzeichnis heraus.
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(path.resolve(config.server.outputDir) + path.sep)) {
      throw badRequest('Ungültiger Pfad.');
    }
    if (!fs.existsSync(resolved)) {
      throw Object.assign(new Error('Datei nicht gefunden.'), { status: 404, code: 'not_found' });
    }

    res.download(resolved, requested);
  }));

  // ------------------------------------------------------------- Einstellungen

  /**
   * GET /api/settings - aktuelle Einstellungen, nur für Administratoren.
   * Zugangsdaten stehen hier nicht drin, wohl aber die Empfängeradressen und
   * die Karten-IDs. Beides sieht ein Betrachter auch sonst nirgends - und mit
   * einer Karten-ID ließe sich an einer Wallbox, die nur die UID prüft, auf
   * fremde Rechnung laden.
   */
  router.get('/settings', requireRole('admin'), (req, res) => {
    res.json(settingsStore.load());
  });

  /**
   * PUT /api/settings - Einstellungen speichern.
   * Es wird gezielt gewhitelistet: unbekannte Felder aus dem Body werden verworfen,
   * damit über die API keine Secrets in settings.json geschmuggelt werden können.
   */
  router.put('/settings', requireRole('admin'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const patch = {};

    if (body.wallbox) {
      patch.wallbox = {};
      if (typeof body.wallbox.displayName === 'string') {
        patch.wallbox.displayName = body.wallbox.displayName.trim().slice(0, 120);
      }
    }

    if (body.billing) {
      patch.billing = {};
      if (body.billing.pricePerKwh !== undefined) {
        const price = Number.parseFloat(body.billing.pricePerKwh);
        if (!Number.isFinite(price) || price < 0 || price > 10) {
          throw badRequest('Strompreis muss zwischen 0 und 10 liegen.');
        }
        patch.billing.pricePerKwh = price;
      }
      for (const key of ['currency', 'locale', 'timezone', 'logoUrl', 'footerNote']) {
        if (typeof body.billing[key] === 'string') patch.billing[key] = body.billing[key].trim().slice(0, 500);
      }
      if (body.billing.margins && typeof body.billing.margins === 'object') {
        // Ränder werden hier geprüft UND beim Rendern noch einmal begrenzt:
        // settings.json lässt sich auch von Hand bearbeiten.
        const margins = {};
        for (const side of ['top', 'right', 'bottom', 'left']) {
          if (body.billing.margins[side] === undefined) continue;
          const value = Number.parseFloat(body.billing.margins[side]);
          if (!Number.isFinite(value) || value < 5 || value > 60) {
            throw badRequest(
              `Seitenrand "${side}" muss zwischen 5 und 60 mm liegen (übliche Drucker `
              + 'können die äußersten 5 mm nicht bedrucken).'
            );
          }
          margins[side] = value;
        }
        if (Object.keys(margins).length > 0) patch.billing.margins = margins;
      }

      if (patch.billing.timezone) {
        // Ungültige Zeitzone würde erst am Monatsende beim Rendern knallen.
        try {
          new Intl.DateTimeFormat('de-DE', { timeZone: patch.billing.timezone });
        } catch {
          throw badRequest(`Unbekannte Zeitzone: ${patch.billing.timezone}`);
        }
      }
    }

    if (body.mail) {
      patch.mail = {};
      if (typeof body.mail.from === 'string') patch.mail.from = body.mail.from.trim();
      if (typeof body.mail.subjectPrefix === 'string') patch.mail.subjectPrefix = body.mail.subjectPrefix.trim().slice(0, 120);
      for (const key of ['to', 'cc']) {
        if (body.mail[key] !== undefined) {
          const list = Array.isArray(body.mail[key])
            ? body.mail[key]
            : String(body.mail[key]).split(/[,;\n]/);
          const cleaned = list.map((entry) => String(entry).trim()).filter(Boolean);
          const invalid = cleaned.filter((entry) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry));
          if (invalid.length > 0) throw badRequest(`Ungültige E-Mail-Adresse(n): ${invalid.join(', ')}`);
          patch.mail[key] = cleaned;
        }
      }
    }

    // Ladekarten werden hier NICHT mehr entgegengenommen: sie gehoeren zu
    // einem Fahrzeug und werden im Fuhrpark gepflegt (/api/fleet/cards/...).
    // Zwei Schreibwege auf dieselben Daten waeren eine Fehlerquelle.

    if (body.scheduler) {
      patch.scheduler = {};
      if (body.scheduler.enabled !== undefined) patch.scheduler.enabled = Boolean(body.scheduler.enabled);
      if (typeof body.scheduler.runPolicy === 'string'
          && ['last-day-of-month', 'always'].includes(body.scheduler.runPolicy)) {
        patch.scheduler.runPolicy = body.scheduler.runPolicy;
      }
    }

    const saved = settingsStore.save(patch, { userId: req.user.id });

    audit.log({
      action: audit.ACTIONS.SETTINGS_UPDATED,
      user: req.user,
      detail: Object.keys(patch).join(', '),
      ip: req.ip,
    });

    res.json({ ok: true, settings: saved });
  }));

  // -------------------------------------------------------------------- Health

  /**
   * GET /api/health - Zustand von App und Wallbox-Verbindung.
   * Nutzbar als Docker-Healthcheck (benötigt Basic-Auth-Credentials).
   */
  router.get('/health', asyncHandler(async (req, res) => {
    // Im Connector-Betrieb sagt "erreichbar" nichts über die Wallbox aus,
    // sondern darüber, ob sich der Connector noch meldet.
    const source = await sessionSource.getSourceHealth(mennekesClient);
    res.status(source.reachable ? 200 : 503).json({
      status: source.reachable ? 'ok' : 'degraded',
      uptimeSeconds: Math.round(process.uptime()),
      dataSource: source,
      wallbox: source,
      database: { ok: true, users: require('../repositories/userRepository').count() },
      liveSubscribers: liveFeed.subscriberCount,
      version: require('../../package.json').version,
    });
  }));

  return router;
}

module.exports = { createApiRouter };
