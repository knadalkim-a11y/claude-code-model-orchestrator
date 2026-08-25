const COMPANY_PLUGIN_ID = "company-v1-orchestrator";

export function buildCcrLegacyConfig(materialized, options) {
  const providers = Object.values(materialized.providers).map((provider) => {
    const models = Object.values(materialized.models).filter((model) => model.provider.key === provider.key);
    const modelMetadata = {};
    for (const model of models) {
      const pricing = materialized.pricing.models[model.key];
      modelMetadata[model.modelId] = {
        pricing: compactObject({
          cacheReadUsdPerMillionTokens: pricing.cacheReadPerMillion,
          cacheWriteUsdPerMillionTokens: pricing.cacheWritePerMillion,
          inputUsdPerMillionTokens: pricing.inputPerMillion,
          outputUsdPerMillionTokens: pricing.outputPerMillion
        })
      };
    }
    return {
      api_key: "",
      baseUrl: provider.baseUrl,
      enabled: true,
      modelDescriptions: {},
      modelDisplayNames: Object.fromEntries(models.map((model) => [model.modelId, model.displayName])),
      modelMetadata,
      models: models.map((model) => model.modelId),
      name: provider.ccrName,
      protocolDetectionMode: "manual",
      type: provider.protocol
    };
  });

  const virtualModelProfiles = Object.entries(materialized.roles).map(([role, config]) => ({
    baseModel: {
      fixedModel: config.model.selector,
      mode: "fixed"
    },
    description: roleDescription(role),
    displayName: role,
    enabled: true,
    execution: {
      clientToolsPolicy: "allow",
      mode: "decorate_only",
      streamMode: "optimistic"
    },
    id: `company-role-${role.toLowerCase().replaceAll("_", "-")}`,
    key: `company-role-${role.toLowerCase().replaceAll("_", "-")}`,
    match: {
      exactAliases: [role],
      prefixes: [],
      suffixes: []
    },
    materialization: {
      descriptionTemplate: roleDescription(role),
      displayNameTemplate: role,
      enabled: true,
      includeInGatewayModels: true
    },
    tools: []
  }));

  const profileDefinition = materialized.definition.policy;
  const staticProfile = buildStaticProfile(profileDefinition.static_profile, materialized.roles);
  const manualProfiles = profileDefinition.manual_profiles.map((profile) =>
    buildForcedProfile(profile, materialized.models[profile.model], true)
  );
  const baselineDefinition = profileDefinition.eval_profiles.baseline;
  const baselineProfile = buildForcedProfile(
    baselineDefinition,
    materialized.models[baselineDefinition.model],
    false
  );

  return {
    Providers: providers,
    Router: {
      builtInRules: {
        "claude-code": { enabled: true },
        codex: { enabled: true }
      },
      fallback: { mode: "off", models: [], retryCount: 0 },
      rules: []
    },
    observability: {
      agentAnalysis: false,
      requestLogBodyCapture: "none",
      requestLogSuccessSampleRate: 1,
      requestLogs: true
    },
    plugins: [
      {
        config: buildPluginConfig(materialized, {
          baselineProfileId: baselineProfile.id,
          staticProfileId: staticProfile.id
        }),
        enabled: true,
        id: COMPANY_PLUGIN_ID,
        module: options.extensionModulePath,
        permissions: [
          "trusted-code",
          "gateway-request-transforms",
          "core-provider-plugins",
          "sqlite-store"
        ],
        surfaces: { apps: false, gateway: true, provider: true }
      }
    ],
    profile: {
      enabled: true,
      profiles: [staticProfile, ...manualProfiles, baselineProfile]
    },
    virtualModelProfiles
  };
}

export function assertGeneratedConfigContainsNoSecrets(config, materialized, env = process.env) {
  for (const provider of config.Providers ?? []) {
    if (provider.api_key || provider.apiKey || provider.apikey) {
      throw new Error("Generated provider config contains a persistent API key.");
    }
  }
  const serialized = JSON.stringify(config);
  for (const provider of Object.values(materialized.providers)) {
    const secret = env[provider.apiKeyEnv];
    if (typeof secret === "string" && secret && serialized.includes(secret)) {
      throw new Error(`Generated config contains the value of ${provider.apiKeyEnv}.`);
    }
  }
}

function buildStaticProfile(definition, roles) {
  return {
    agent: "claude-code",
    enabled: true,
    env: {
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1"
    },
    fableModel: roles[definition.tier_roles.haiku].selector,
    haikuModel: roles[definition.tier_roles.haiku].selector,
    id: definition.id,
    managedCompact: false,
    model: "",
    name: definition.name,
    opusModel: roles[definition.tier_roles.opus].selector,
    routing: { enabled: true, enhancedRoute: true, rules: [] },
    scope: "ccr",
    smallFastModel: roles[definition.tier_roles.haiku].selector,
    sonnetModel: roles[definition.tier_roles.sonnet].selector,
    surface: "cli"
  };
}

function buildForcedProfile(definition, model, manualOverride) {
  const target = model.selector;
  return {
    agent: "claude-code",
    enabled: true,
    env: {
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
      CLAUDE_CODE_SUBAGENT_MODEL: target,
      COMPANY_MANUAL_OVERRIDE: manualOverride ? "true" : "false"
    },
    fableModel: target,
    haikuModel: target,
    id: definition.id,
    managedCompact: false,
    model: target,
    name: definition.name,
    opusModel: target,
    routing: { enabled: true, enhancedRoute: true, rules: [] },
    scope: "ccr",
    smallFastModel: target,
    sonnetModel: target,
    surface: "cli"
  };
}

function buildPluginConfig(materialized, profileIds) {
  return {
    apiVersion: 1,
    models: Object.fromEntries(Object.entries(materialized.models).map(([key, model]) => [key, {
      category: model.category,
      displayName: model.displayName,
      modelId: model.modelId,
      pricing: materialized.pricing.models[key],
      providerName: model.provider.ccrName,
      selector: model.selector
    }])),
    profiles: {
      baseline: profileIds.baselineProfileId,
      manual: materialized.definition.policy.manual_profiles.map((profile) => profile.id),
      static: profileIds.staticProfileId
    },
    providers: Object.values(materialized.providers).map((provider) => ({
      apiKeyEnv: provider.apiKeyEnv,
      auth: provider.auth,
      name: provider.ccrName
    })),
    roles: Object.fromEntries(Object.entries(materialized.roles).map(([role, config]) => [role, {
      modelKey: config.modelKey,
      physicalSelector: config.model.selector,
      selector: config.selector
    }])),
    telemetry: {
      enabledEnv: "COMPANY_TELEMETRY_ENABLED",
      pathEnv: "COMPANY_TELEMETRY_PATH",
      pollIntervalMs: 5000
    }
  };
}

function roleDescription(role) {
  if (role === "LOCAL_FAST") return "Static V1 fast local role for Explore, search, and background work.";
  if (role === "LOCAL_CODE") return "Static V1 local coding role for main execution and implementation.";
  if (role === "PAID_BALANCED") return "Paid balanced role used only by explicit user selection in V1.";
  return "Paid strong role for planning and explicit high-capability selection.";
}

function compactObject(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined));
}
