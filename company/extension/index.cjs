"use strict";

const { randomBytes } = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createTelemetryExporter } = require("./telemetry-exporter.cjs");
const evalRunHeader = "x-company-eval-run-id";
const evalCaseHeader = "x-company-eval-case-id";

module.exports = {
  async setup(ctx) {
    const pluginConfig = validatePluginConfig(ctx.pluginConfig);
    enforceBodyFreeRequestLogging(ctx.config, ctx.logger);
    const restoreGatewayLoggingEnvironment = disableGatewayPayloadLogging();
    let restoreRuntimeAuthEnvironment = () => {};

    try {
      restoreRuntimeAuthEnvironment = registerRuntimeProviderAuth(ctx, pluginConfig.providers);
      const store = await ctx.openSqliteStore({
        filename: "company-v1-telemetry.sqlite",
        migrate(database) {
          database.exec(`
            CREATE TABLE IF NOT EXISTS company_settings (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS company_export_state (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS company_route_metadata (
              request_id TEXT PRIMARY KEY,
              timestamp TEXT,
              session_hash TEXT,
              logical_role TEXT NOT NULL DEFAULT 'UNKNOWN',
              route_reason TEXT NOT NULL DEFAULT 'unclassified',
              manual_override INTEGER NOT NULL DEFAULT 0,
              requested_model TEXT NOT NULL DEFAULT 'UNKNOWN',
              model_key TEXT,
              provider TEXT NOT NULL DEFAULT 'UNKNOWN',
              local_or_paid TEXT NOT NULL DEFAULT 'unknown'
            );
            CREATE INDEX IF NOT EXISTS company_route_metadata_timestamp_idx
            ON company_route_metadata(timestamp);
            CREATE TABLE IF NOT EXISTS company_eval_metadata (
              request_id TEXT PRIMARY KEY,
              eval_run_id TEXT NOT NULL,
              eval_case_id TEXT NOT NULL
            );
          `);
        }
      });
      const telemetry = await loadTelemetryHelpers();
      const enabledEnv = pluginConfig.telemetry?.enabledEnv || "COMPANY_TELEMETRY_ENABLED";
      const telemetryIsEnabled = telemetry.telemetryEnabled(process.env[enabledEnv]);
      const salt = telemetryIsEnabled ? resolveSessionSalt(store) : undefined;
      let metadataWarningWritten = false;

      ctx.registerGatewayRequestTransform({
        id: "company-v1-safe-route-metadata",
        transform(input) {
          if (telemetryIsEnabled) {
            try {
              const metadata = telemetry.deriveRouteMetadata(input, pluginConfig, salt, {
                evalCaseId: requestHeader(input?.headers, evalCaseHeader),
                evalRunId: requestHeader(input?.headers, evalRunHeader)
              });
              storeRouteMetadata(store, metadata);
            } catch {
              if (!metadataWarningWritten) {
                metadataWarningWritten = true;
                ctx.logger.warn("A privacy-safe route metadata record could not be stored.");
              }
            }
          }
          return {
            headers: {
              [evalCaseHeader]: null,
              [evalRunHeader]: null
            }
          };
        }
      });

      const exporter = createTelemetryExporter({
        ctx,
        pluginConfig,
        salt,
        store,
        telemetry
      });
      return {
        async stop() {
          try {
            await exporter.stop();
          } finally {
            try {
              restoreRuntimeAuthEnvironment();
            } finally {
              restoreGatewayLoggingEnvironment();
            }
          }
        }
      };
    } catch (error) {
      restoreRuntimeAuthEnvironment();
      // Plugin startup failures are non-fatal to CCR. Keep payload logging
      // disabled in this process so a gateway that continues cannot emit a
      // prompt or internal endpoint before the configuration is corrected.
      throw error;
    }
  }
};

function enforceBodyFreeRequestLogging(config, logger) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Company V1 requires a CCR configuration snapshot before the extension can start.");
  }
  if (!config.observability || typeof config.observability !== "object" || Array.isArray(config.observability)) {
    config.observability = {};
  }
  if (config.observability.requestLogBodyCapture !== "none") {
    config.observability.requestLogBodyCapture = "none";
    logger?.warn?.("Company V1 disabled CCR request/response body capture in memory; persist requestLogBodyCapture=none.");
  }
}

function disableGatewayPayloadLogging() {
  const names = ["GATEWAY_LOG_ENABLED", "GATEWAY_LOG_LEVEL"];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.GATEWAY_LOG_ENABLED = "false";
  process.env.GATEWAY_LOG_LEVEL = "silent";
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

function registerRuntimeProviderAuth(ctx, providers) {
  const secrets = providers.map((provider) => {
    const secret = runtimeSecret(provider.apiKeyEnv);
    if (!secret) {
      throw new Error(`Missing required environment variable: ${provider.apiKeyEnv}.`);
    }
    return { provider, secret };
  });
  const previousEnvironment = new Map();
  const restore = () => {
    for (const [name, previous] of previousEnvironment) {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
    previousEnvironment.clear();
  };

  try {
    for (const { provider, secret } of secrets) {
      const headerEnv = runtimeAuthHeaderEnv(provider);
      if (!previousEnvironment.has(headerEnv)) previousEnvironment.set(headerEnv, process.env[headerEnv]);
      process.env[headerEnv] = provider.auth === "bearer" ? `Bearer ${secret}` : secret;
      const secretReference = { from: `env.${headerEnv}` };
      ctx.registerCoreGatewayProviderPlugin({
        auth: provider.auth === "bearer"
          ? {
              headers: { authorization: secretReference },
              removeHeaders: ["x-api-key", "api-key"],
              strict: true
            }
          : {
              headers: { "x-api-key": secretReference },
              removeHeaders: ["authorization"],
              strict: true
            },
        key: `company-v1-env-auth-${slug(provider.name)}`,
        providerName: provider.name
      });
    }
    return restore;
  } catch (error) {
    restore();
    throw error;
  }
}

function runtimeAuthHeaderEnv(provider) {
  const auth = provider.auth === "bearer" ? "BEARER" : "X_API_KEY";
  return `COMPANY_CCR_${auth}_${provider.apiKeyEnv}`;
}

function validatePluginConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.apiVersion !== 1) {
    throw new Error("Company extension configuration version 1 is required.");
  }
  if (!Array.isArray(value.providers) || value.providers.length === 0) {
    throw new Error("Company extension provider configuration is required.");
  }
  const providers = value.providers.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Company extension provider configuration is invalid.");
    }
    const name = safeName(raw.name, "provider name");
    const apiKeyEnv = safeEnvName(raw.apiKeyEnv);
    if (raw.auth !== "bearer" && raw.auth !== "x-api-key") {
      throw new Error("Company extension provider authentication is invalid.");
    }
    return { apiKeyEnv, auth: raw.auth, name };
  });
  return { ...value, providers };
}

function storeRouteMetadata(store, metadata) {
  store.exec(`
    INSERT INTO company_route_metadata (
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
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET
      timestamp = excluded.timestamp,
      session_hash = excluded.session_hash,
      logical_role = excluded.logical_role,
      route_reason = excluded.route_reason,
      manual_override = excluded.manual_override,
      requested_model = excluded.requested_model,
      model_key = excluded.model_key,
      provider = excluded.provider,
      local_or_paid = excluded.local_or_paid
  `, [
    metadata.requestId,
    metadata.timestamp,
    metadata.sessionHash,
    metadata.logicalRole,
    metadata.routeReason,
    metadata.manualOverride ? 1 : 0,
    metadata.requestedModel,
    metadata.modelKey,
    metadata.provider,
    metadata.localOrPaid
  ]);
  if (metadata.evalRunId && metadata.evalCaseId) {
    store.exec(`
      INSERT INTO company_eval_metadata (request_id, eval_run_id, eval_case_id)
      VALUES (?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET
        eval_run_id = excluded.eval_run_id,
        eval_case_id = excluded.eval_case_id
    `, [metadata.requestId, metadata.evalRunId, metadata.evalCaseId]);
  }
}

function resolveSessionSalt(store) {
  const configured = runtimeSecret("COMPANY_TELEMETRY_SALT");
  if (configured) return configured;
  const existing = queryPluginStore(
    store,
    "SELECT value FROM company_settings WHERE key = ? LIMIT 1",
    ["session_hash_salt"]
  )[0]?.value;
  if (typeof existing === "string" && existing) return existing;
  const generated = randomBytes(32).toString("hex");
  store.exec(
    "INSERT OR IGNORE INTO company_settings (key, value) VALUES (?, ?)",
    ["session_hash_salt", generated]
  );
  return queryPluginStore(
    store,
    "SELECT value FROM company_settings WHERE key = ? LIMIT 1",
    ["session_hash_salt"]
  )[0]?.value || generated;
}

function queryPluginStore(store, sql, params = []) {
  const resultSets = store.exec(sql, params);
  const result = resultSets[0];
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(
    result.columns.map((column, index) => [column, values[index]])
  ));
}

async function loadTelemetryHelpers() {
  const modulePath = path.resolve(__dirname, "../lib/telemetry.mjs");
  return import(pathToFileURL(modulePath).href);
}

function runtimeSecret(envName) {
  const value = process.env[envName];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeEnvName(value) {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(value)) {
    throw new Error("Company extension API key environment name is invalid.");
  }
  return value;
}

function safeName(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 160) {
    throw new Error(`Company extension ${label} is invalid.`);
  }
  return value.trim();
}

function requestHeader(headers, name) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string") return value.trim();
  }
  return undefined;
}

function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
}
