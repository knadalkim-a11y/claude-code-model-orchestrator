import fs from "node:fs";
import yaml from "js-yaml";

export const LOGICAL_ROLES = [
  "LOCAL_FAST",
  "LOCAL_CODE",
  "PAID_BALANCED",
  "PAID_STRONG"
];

export const SUPPORTED_PROTOCOLS = new Set([
  "anthropic_messages",
  "openai_chat_completions",
  "openai_responses"
]);

export class CompanyConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompanyConfigError";
  }
}

export function loadCompanyDefinition(paths) {
  const models = readYaml(paths.models, "models");
  const policy = readYaml(paths.policy, "policy");
  const pricing = readYaml(paths.pricing, "pricing");
  validateModelsDefinition(models);
  validatePolicyDefinition(policy, models);
  validatePricingDefinition(pricing, models);
  return { models, policy, pricing };
}

export function materializeCompanyDefinition(definition, env = process.env, options = {}) {
  const requireCredentials = options.requireCredentials !== false;
  const missing = new Set();
  const providers = {};

  for (const [providerKey, provider] of Object.entries(definition.models.providers)) {
    if (provider.enabled === false) continue;
    const baseUrl = resolveLiteralOrEnv(provider.base_url, provider.base_url_env, env, missing);
    if (requireCredentials && !readEnv(env, provider.api_key_env)) {
      missing.add(provider.api_key_env);
    }
    providers[providerKey] = {
      auth: provider.auth,
      apiKeyEnv: provider.api_key_env,
      baseUrl,
      ccrName: provider.ccr_name,
      key: providerKey,
      protocol: provider.protocol
    };
  }

  const models = {};
  for (const [modelKey, model] of Object.entries(definition.models.models)) {
    if (model.enabled === false) continue;
    const provider = providers[model.provider];
    if (!provider) continue;
    const modelId = resolveLiteralOrEnv(model.model_id, model.model_id_env, env, missing);
    models[modelKey] = {
      category: model.category,
      displayName: model.display_name,
      key: modelKey,
      modelId,
      modelIdEnv: model.model_id_env,
      provider,
      selector: modelId ? `${provider.ccrName}/${modelId}` : undefined
    };
    if (modelId) validateResolvedModelId(modelId, modelKey, model.model_id_env);
  }

  if (missing.size > 0) {
    throw new CompanyConfigError(
      `Missing required environment variables: ${[...missing].filter(Boolean).sort().join(", ")}`
    );
  }

  for (const provider of Object.values(providers)) {
    validateResolvedUrl(provider.baseUrl, provider.key, definition.models.providers[provider.key].base_url_env);
  }

  const roles = {};
  for (const role of LOGICAL_ROLES) {
    const candidates = definition.policy.roles[role].candidates;
    const selectedModelKey = candidates.find((candidate) => models[candidate]);
    if (!selectedModelKey) {
      throw new CompanyConfigError(`Role ${role} has no enabled candidate.`);
    }
    roles[role] = {
      candidates: [...candidates],
      model: models[selectedModelKey],
      modelKey: selectedModelKey,
      selector: `Fusion/${role}`
    };
  }

  const pricing = materializePricing(definition.pricing, models);
  return {
    definition,
    models,
    pricing,
    providers,
    roles
  };
}

export function explainCompanyRoles(definition, env = process.env) {
  return LOGICAL_ROLES.map((role) => {
    const candidates = definition.policy.roles[role].candidates;
    const modelKey = candidates.find((candidate) => definition.models.models[candidate]?.enabled !== false);
    if (!modelKey) {
      throw new CompanyConfigError(`Role ${role} has no enabled candidate.`);
    }
    const model = definition.models.models[modelKey];
    const provider = definition.models.providers[model.provider];
    const modelId = model.model_id || readEnv(env, model.model_id_env);
    return {
      apiCostCategory: model.category === "local" ? "free" : "paid-configured",
      modelIdSource: model.model_id_env || "literal config",
      modelKey,
      provider: model.provider,
      providerName: provider.ccr_name,
      resolved: Boolean(modelId),
      role,
      selectionSource: "V1 static policy"
    };
  });
}

function readYaml(file, label) {
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch {
    throw new CompanyConfigError(`Unable to read ${label} config.`);
  }
  try {
    const value = yaml.load(source);
    return requireRecord(value, `${label} config`);
  } catch (error) {
    if (error instanceof CompanyConfigError) throw error;
    throw new CompanyConfigError(`${label} config is not valid YAML.`);
  }
}

function validateModelsDefinition(value) {
  requireVersion(value, "models");
  const providers = requireRecord(value.providers, "models.providers");
  const models = requireRecord(value.models, "models.models");
  if (Object.keys(providers).length === 0 || Object.keys(models).length === 0) {
    throw new CompanyConfigError("At least one provider and model are required.");
  }

  for (const [key, raw] of Object.entries(providers)) {
    const provider = requireRecord(raw, `providers.${key}`);
    requireName(key, `provider key ${key}`);
    requireString(provider.ccr_name, `providers.${key}.ccr_name`);
    if (provider.ccr_name.includes("/")) {
      throw new CompanyConfigError(`providers.${key}.ccr_name must not contain '/'.`);
    }
    if (!SUPPORTED_PROTOCOLS.has(provider.protocol)) {
      throw new CompanyConfigError(`providers.${key}.protocol is unsupported.`);
    }
    if (provider.auth !== "bearer" && provider.auth !== "x-api-key") {
      throw new CompanyConfigError(`providers.${key}.auth must be bearer or x-api-key.`);
    }
    requireEnvName(provider.api_key_env, `providers.${key}.api_key_env`);
    if (!provider.base_url && !provider.base_url_env) {
      throw new CompanyConfigError(`providers.${key} requires base_url or base_url_env.`);
    }
    if (provider.base_url_env) requireEnvName(provider.base_url_env, `providers.${key}.base_url_env`);
    if ("api_key" in provider || "apiKey" in provider || "apikey" in provider) {
      throw new CompanyConfigError(`providers.${key} must reference api_key_env, never a literal key.`);
    }
  }

  for (const [key, raw] of Object.entries(models)) {
    const model = requireRecord(raw, `models.${key}`);
    requireName(key, `model key ${key}`);
    if (!providers[model.provider]) {
      throw new CompanyConfigError(`models.${key}.provider is not configured.`);
    }
    if (!model.model_id && !model.model_id_env) {
      throw new CompanyConfigError(`models.${key} requires model_id or model_id_env.`);
    }
    if (model.model_id_env) requireEnvName(model.model_id_env, `models.${key}.model_id_env`);
    if (model.category !== "local" && model.category !== "paid") {
      throw new CompanyConfigError(`models.${key}.category must be local or paid.`);
    }
    requireString(model.display_name, `models.${key}.display_name`);
    if (model.category === "local") {
      const provider = providers[model.provider];
      if (provider.base_url && !provider.base_url_env) {
        throw new CompanyConfigError(`Local provider ${model.provider} must use base_url_env.`);
      }
      if (model.model_id && !model.model_id_env) {
        throw new CompanyConfigError(`Local model ${key} must use model_id_env.`);
      }
    }
  }
}

function validatePolicyDefinition(value, modelsDefinition) {
  requireVersion(value, "policy");
  const roles = requireRecord(value.roles, "policy.roles");
  for (const role of LOGICAL_ROLES) {
    const config = requireRecord(roles[role], `policy.roles.${role}`);
    const candidates = requireStringList(config.candidates, `policy.roles.${role}.candidates`);
    if (candidates.length === 0) throw new CompanyConfigError(`Role ${role} requires candidates.`);
    for (const candidate of candidates) {
      if (!modelsDefinition.models[candidate]) {
        throw new CompanyConfigError(`Role ${role} references unknown model ${candidate}.`);
      }
    }
  }

  const staticProfile = requireRecord(value.static_profile, "policy.static_profile");
  requireName(staticProfile.id, "policy.static_profile.id");
  requireString(staticProfile.name, "policy.static_profile.name");
  if (staticProfile.start_model !== "opusplan") {
    throw new CompanyConfigError("V1 static_profile.start_model must be opusplan.");
  }
  const tierRoles = requireRecord(staticProfile.tier_roles, "policy.static_profile.tier_roles");
  for (const tier of ["haiku", "sonnet", "opus"]) {
    if (!LOGICAL_ROLES.includes(tierRoles[tier])) {
      throw new CompanyConfigError(`policy.static_profile.tier_roles.${tier} is invalid.`);
    }
  }

  const manualProfiles = requireList(value.manual_profiles, "policy.manual_profiles");
  const profileIds = new Set([staticProfile.id]);
  for (const [index, raw] of manualProfiles.entries()) {
    const profile = requireRecord(raw, `policy.manual_profiles.${index}`);
    requireName(profile.id, `policy.manual_profiles.${index}.id`);
    requireString(profile.name, `policy.manual_profiles.${index}.name`);
    if (!modelsDefinition.models[profile.model]) {
      throw new CompanyConfigError(`Manual profile ${profile.id} references an unknown model.`);
    }
    if (profileIds.has(profile.id)) {
      throw new CompanyConfigError(`Profile id ${profile.id} is duplicated.`);
    }
    profileIds.add(profile.id);
  }

  const evalProfiles = requireRecord(value.eval_profiles, "policy.eval_profiles");
  const baseline = requireRecord(evalProfiles.baseline, "policy.eval_profiles.baseline");
  requireName(baseline.id, "policy.eval_profiles.baseline.id");
  requireString(baseline.name, "policy.eval_profiles.baseline.name");
  if (!modelsDefinition.models[baseline.model]) {
    throw new CompanyConfigError("Baseline profile references an unknown model.");
  }
  if (profileIds.has(baseline.id)) {
    throw new CompanyConfigError(`Profile id ${baseline.id} is duplicated.`);
  }
  const v1 = requireRecord(evalProfiles.v1, "policy.eval_profiles.v1");
  if (v1.profile !== staticProfile.id) {
    throw new CompanyConfigError("V1 eval profile must reference static_profile.id.");
  }
  if (value.routing?.fallback !== "off") {
    throw new CompanyConfigError("V1 routing fallback must be off.");
  }
}

function validatePricingDefinition(value, modelsDefinition) {
  requireVersion(value, "pricing");
  const pricing = requireRecord(value.pricing, "pricing.pricing");
  const fields = [
    "input_per_million",
    "output_per_million",
    "cache_read_per_million",
    "cache_write_per_million"
  ];
  for (const [modelKey, model] of Object.entries(modelsDefinition.models)) {
    const entry = requireRecord(pricing[modelKey] ?? {}, `pricing.${modelKey}`);
    for (const field of fields) {
      const number = entry[field];
      if (number !== null && number !== undefined && (!Number.isFinite(number) || number < 0)) {
        throw new CompanyConfigError(`pricing.${modelKey}.${field} must be a non-negative number or blank.`);
      }
      if (model.category === "local" && number !== 0) {
        throw new CompanyConfigError(`Local pricing ${modelKey}.${field} must be 0.`);
      }
    }
  }

  const baselines = requireRecord(value.baselines, "pricing.baselines");
  for (const [name, raw] of Object.entries(baselines)) {
    const baseline = requireRecord(raw, `pricing.baselines.${name}`);
    if (baseline.strategy === "model") {
      if (!modelsDefinition.models[baseline.model]) {
        throw new CompanyConfigError(`Baseline ${name} references an unknown model.`);
      }
      continue;
    }
    if (baseline.strategy === "role_map") {
      const roles = requireRecord(baseline.roles, `pricing.baselines.${name}.roles`);
      for (const role of LOGICAL_ROLES) {
        const modelKey = roles[role];
        if (modelKey !== null && modelKey !== undefined && !modelsDefinition.models[modelKey]) {
          throw new CompanyConfigError(`Baseline ${name} role ${role} references an unknown model.`);
        }
      }
      continue;
    }
    throw new CompanyConfigError(`Baseline ${name} has an unsupported strategy.`);
  }
}

function materializePricing(pricingDefinition, models) {
  const pricing = {};
  for (const [modelKey, model] of Object.entries(models)) {
    const raw = pricingDefinition.pricing[modelKey] ?? {};
    pricing[modelKey] = {
      cacheReadPerMillion: model.category === "local" ? 0 : nullableNumber(raw.cache_read_per_million),
      cacheWritePerMillion: model.category === "local" ? 0 : nullableNumber(raw.cache_write_per_million),
      inputPerMillion: model.category === "local" ? 0 : nullableNumber(raw.input_per_million),
      outputPerMillion: model.category === "local" ? 0 : nullableNumber(raw.output_per_million)
    };
  }
  return {
    baselines: structuredClone(pricingDefinition.baselines),
    models: pricing
  };
}

function resolveLiteralOrEnv(literal, envName, env, missing) {
  if (typeof literal === "string" && literal.trim()) return literal.trim();
  const value = readEnv(env, envName);
  if (!value && envName) missing.add(envName);
  return value;
}

function validateResolvedUrl(value, providerKey, envName) {
  try {
    const url = new URL(value);
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("unsafe URL");
    }
  } catch {
    throw new CompanyConfigError(`Invalid URL in ${envName || `provider ${providerKey} base_url`}.`);
  }
}

function validateResolvedModelId(value, modelKey, envName) {
  if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CompanyConfigError(`Invalid model ID in ${envName || `model ${modelKey}`}.`);
  }
}

function readEnv(env, name) {
  if (!name) return undefined;
  const value = env[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requireVersion(value, label) {
  if (value.version !== 1) throw new CompanyConfigError(`${label} config version must be 1.`);
}

function requireRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CompanyConfigError(`${label} must be an object.`);
  }
  return value;
}

function requireList(value, label) {
  if (!Array.isArray(value)) throw new CompanyConfigError(`${label} must be a list.`);
  return value;
}

function requireStringList(value, label) {
  return requireList(value, label).map((entry) => requireString(entry, label));
}

function requireString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new CompanyConfigError(`${label} is required.`);
  return value.trim();
}

function requireName(value, label) {
  const name = requireString(value, label);
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new CompanyConfigError(`${label} contains unsupported characters.`);
  return name;
}

function requireEnvName(value, label) {
  const name = requireString(value, label);
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new CompanyConfigError(`${label} must be an uppercase environment name.`);
  return name;
}

function nullableNumber(value) {
  return Number.isFinite(value) ? Number(value) : null;
}
