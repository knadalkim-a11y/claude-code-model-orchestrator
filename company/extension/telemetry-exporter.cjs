"use strict";

const fs = require("node:fs");
const path = require("node:path");

const usageBatchSize = 500;
const requestLogGraceMs = 10_000;

function createTelemetryExporter(options) {
  const { ctx, pluginConfig, salt, store, telemetry } = options;
  const enabledEnv = pluginConfig.telemetry?.enabledEnv || "COMPANY_TELEMETRY_ENABLED";
  if (!telemetry.telemetryEnabled(process.env[enabledEnv])) return disabledExporter();

  const configuredPath = nonEmptyString(process.env[pluginConfig.telemetry?.pathEnv || "COMPANY_TELEMETRY_PATH"]);
  const outputFile = configuredPath
    ? path.resolve(ctx.paths.pluginDataDir, configuredPath)
    : path.join(ctx.paths.pluginDataDir, "telemetry.jsonl");
  const pollIntervalMs = clampInteger(pluginConfig.telemetry?.pollIntervalMs, 1_000, 60_000, 5_000);
  const usageDbFile = path.join(ctx.paths.dataDir, "usage.sqlite");
  const requestLogsDbFile = path.join(ctx.paths.dataDir, "request-logs.sqlite");
  let timer;
  let activePoll;
  let warned = false;

  const poll = async () => {
    if (activePoll) return activePoll;
    activePoll = Promise.resolve().then(() => exportAvailableRows({
      outputFile,
      pluginConfig,
      requestLogsDbFile,
      salt,
      store,
      telemetry,
      usageDbFile
    })).catch(() => {
      if (!warned) {
        warned = true;
        ctx.logger.warn("Telemetry export is temporarily unavailable and will retry.");
      }
    }).finally(() => {
      activePoll = undefined;
    });
    return activePoll;
  };

  timer = setInterval(() => void poll(), pollIntervalMs);
  timer.unref?.();
  void poll();

  return {
    poll,
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await activePoll;
    }
  };
}

function exportAvailableRows(options) {
  if (!fs.existsSync(options.usageDbFile)) return;
  const usageDatabase = openReadonlyDatabase(options.usageDbFile);
  if (!usageDatabase) throw new Error("Usage telemetry database is unavailable.");
  const requestLogDatabase = fs.existsSync(options.requestLogsDbFile)
    ? openReadonlyDatabase(options.requestLogsDbFile)
    : undefined;

  try {
    const lastUsageId = readStateInteger(options.store, "last_usage_id");
    const completedBefore = new Date(Date.now() - requestLogGraceMs).toISOString();
    const rows = usageDatabase.prepare(`
      SELECT
        id,
        created_at,
        request_id,
        model,
        logical_model,
        provider,
        status_code,
        duration_ms,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens
      FROM usage_events
      WHERE id > ? AND created_at <= ?
      ORDER BY id ASC
      LIMIT ?
    `).all(lastUsageId, completedBefore, usageBatchSize);
    if (rows.length === 0) return;

    const events = rows.map((usageRow) => {
      const routeMetadata = readRouteMetadata(options.store, usageRow.request_id);
      const requestLog = readRequestLog(requestLogDatabase, usageRow.request_id);
      return options.telemetry.buildTelemetryEvent(
        usageRow,
        routeMetadata,
        requestLog,
        options.pluginConfig,
        options.salt
      );
    });
    appendEvents(options.outputFile, events, options.telemetry);
    writeState(options.store, "last_usage_id", String(rows.at(-1).id));
  } finally {
    requestLogDatabase?.close();
    usageDatabase.close();
  }
}

function openReadonlyDatabase(file) {
  try {
    const Database = require("better-sqlite3");
    const database = new Database(file, { fileMustExist: true, readonly: true, timeout: 1_000 });
    database.pragma("query_only = ON");
    return database;
  } catch {
    return undefined;
  }
}

function readRequestLog(database, requestId) {
  if (!database || !nonEmptyString(requestId)) return undefined;
  try {
    return database.prepare(`
      SELECT
        model,
        requested_model,
        resolved_model,
        response_model,
        route_attempt_count,
        status_code
      FROM request_logs
      WHERE source_usage_id IS NULL AND request_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(requestId);
  } catch {
    return undefined;
  }
}

function readRouteMetadata(store, requestId) {
  if (!nonEmptyString(requestId)) return undefined;
  const rows = queryPluginStore(store, `
    SELECT
      request_id,
      timestamp,
      session_hash,
      logical_role,
      route_reason,
      manual_override,
      requested_model,
      model_key,
      provider,
      local_or_paid
    FROM company_route_metadata
    WHERE request_id = ?
    LIMIT 1
  `, [requestId]);
  return rows[0];
}

function readStateInteger(store, key) {
  const row = queryPluginStore(
    store,
    "SELECT value FROM company_export_state WHERE key = ? LIMIT 1",
    [key]
  )[0];
  const value = Number(row?.value);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function writeState(store, key, value) {
  store.exec(`
    INSERT INTO company_export_state (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `, [key, value]);
}

function queryPluginStore(store, sql, params = []) {
  const resultSets = store.exec(sql, params);
  const result = resultSets[0];
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(
    result.columns.map((column, index) => [column, values[index]])
  ));
}

function appendEvents(outputFile, events, telemetry) {
  if (events.length === 0) return;
  fs.mkdirSync(path.dirname(outputFile), { recursive: true, mode: 0o700 });
  const payload = `${events.map((event) => telemetry.serializeTelemetryEvent(event)).join("\n")}\n`;
  fs.appendFileSync(outputFile, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(outputFile, 0o600);
  } catch {
    // Best effort on filesystems that do not expose POSIX permissions.
  }
}

function disabledExporter() {
  return {
    async poll() {},
    async stop() {}
  };
}

function clampInteger(value, minimum, maximum, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? Math.min(maximum, Math.max(minimum, Math.floor(parsed)))
    : fallback;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

module.exports = { createTelemetryExporter };
