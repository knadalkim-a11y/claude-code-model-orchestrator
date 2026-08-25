import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import { loadCompanyDefinition } from "./definition.mjs";

export const DOCTOR_STATUS = Object.freeze({
  FAIL: "FAIL",
  PASS: "PASS",
  SKIPPED: "SKIPPED",
  UNVERIFIED_INTERNAL: "UNVERIFIED_INTERNAL"
});

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 120_000;
const requireFromHere = createRequire(import.meta.url);

class DoctorProtocolError extends Error {
  constructor() {
    super("The upstream response did not satisfy the doctor protocol check.");
    this.name = "DoctorProtocolError";
  }
}

/**
 * Run local checks and, only with an explicit live opt-in, synthetic requests
 * against models whose company category is `local`.
 *
 * CCR's provider probe is an internal TypeScript module and only exercises a
 * non-streaming ping. Importing it from this standalone ESM script would bind
 * the company tooling to CCR build output without covering streaming or tools.
 * This module therefore uses Node's built-in fetch and the same OpenAI Chat
 * wire contract that CCR uses for an `openai_chat_completions` provider. It has
 * no additional runtime dependency and never retains response bodies.
 */
export async function runDoctor(options = {}) {
  const env = options.env ?? process.env;
  const live = options.live === true;
  const rootDir = options.rootDir ?? process.cwd();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const checks = [];

  const systemChecks = options.systemChecks ?? inspectCcrInstallation({
    existsSync: options.existsSync ?? fs.existsSync,
    nodeVersion: options.nodeVersion ?? process.versions.node,
    rootDir
  });
  checks.push(...systemChecks);

  let definition;
  try {
    definition = options.definition ?? loadCompanyDefinition(options.paths);
    checks.push(check("Company configuration", DOCTOR_STATUS.PASS, "YAML schema validation passed."));
  } catch {
    checks.push(check("Company configuration", DOCTOR_STATUS.FAIL, "YAML schema validation failed.", "CONFIG"));
    return finalizeReport({ checks, live });
  }

  const descriptors = localModelDescriptors(definition);
  if (descriptors.length === 0) {
    checks.push(check("Local model configuration", DOCTOR_STATUS.FAIL, "No enabled local model is configured.", "CONFIG"));
    return finalizeReport({ checks, live });
  }

  if (!live) {
    checks.push(check("Internal environment", DOCTOR_STATUS.SKIPPED, "Live environment resolution is disabled."));
    for (const descriptor of descriptors) {
      checks.push(...unverifiedModelChecks(descriptor.label));
    }
    return finalizeReport({ checks, live });
  }

  const timeout = resolveTimeoutMs(env, options.timeoutMs);
  if (!timeout.ok) {
    checks.push(check("Internal environment", DOCTOR_STATUS.FAIL, "COMPANY_DOCTOR_TIMEOUT_MS is invalid.", "CONFIG"));
    for (const descriptor of descriptors) {
      checks.push(...skippedModelChecks(descriptor.label, "Live prerequisites are not satisfied."));
    }
    return finalizeReport({ checks, live });
  }

  const resolved = resolveLocalTargets(definition, env);
  if (!resolved.ok) {
    checks.push(check("Internal environment", DOCTOR_STATUS.FAIL, resolved.detail, "CONFIG"));
    for (const descriptor of descriptors) {
      checks.push(...skippedModelChecks(descriptor.label, "Live prerequisites are not satisfied."));
    }
    return finalizeReport({ checks, live });
  }

  if (typeof fetchImpl !== "function") {
    checks.push(check("Internal environment", DOCTOR_STATUS.FAIL, "Node fetch support is unavailable.", "CONFIG"));
    for (const target of resolved.targets) {
      checks.push(...skippedModelChecks(target.label, "Live prerequisites are not satisfied."));
    }
    return finalizeReport({ checks, live });
  }

  checks.push(check("Internal environment", DOCTOR_STATUS.PASS, "Required local model variables are set."));
  for (const target of resolved.targets) {
    checks.push(...await probeLocalModel(target, {
      fetchImpl,
      timeoutMs: timeout.value
    }));
  }

  return finalizeReport({ checks, live });
}

export function inspectCcrInstallation({ existsSync = fs.existsSync, nodeVersion = process.versions.node, rootDir = process.cwd() } = {}) {
  const checks = [];
  const major = Number.parseInt(String(nodeVersion).split(".")[0] ?? "", 10);
  checks.push(Number.isInteger(major) && major >= 22
    ? check("Node.js runtime", DOCTOR_STATUS.PASS, "Node.js satisfies the CCR minimum version.")
    : check("Node.js runtime", DOCTOR_STATUS.FAIL, "Node.js 22 or newer is required.", "BUILD"));

  const sourceFiles = [
    path.join(rootDir, "package.json"),
    path.join(rootDir, "package-lock.json"),
    path.join(rootDir, "packages", "core", "package.json"),
    path.join(rootDir, "packages", "cli", "package.json")
  ];
  checks.push(sourceFiles.every((file) => existsSync(file))
    ? check("CCR source tree", DOCTOR_STATUS.PASS, "Required repository manifests are present.")
    : check("CCR source tree", DOCTOR_STATUS.FAIL, "Required CCR repository files are missing.", "BUILD"));

  let gatewayInstalled = false;
  try {
    requireFromHere.resolve("@the-next-ai/ai-gateway");
    gatewayInstalled = true;
  } catch {
    gatewayInstalled = false;
  }
  checks.push(gatewayInstalled
    ? check("CCR dependency install", DOCTOR_STATUS.PASS, "The CCR protocol gateway dependency is installed.")
    : check("CCR dependency install", DOCTOR_STATUS.FAIL, "Install repository dependencies before running CCR.", "BUILD"));

  const buildArtifacts = [
    path.join(rootDir, "packages", "cli", "dist", "main", "cli.js"),
    path.join(rootDir, "packages", "core", "dist", "main", "server.js")
  ];
  checks.push(buildArtifacts.every((file) => existsSync(file))
    ? check("CCR build assets", DOCTOR_STATUS.PASS, "CCR CLI and core build assets are present.")
    : check("CCR build assets", DOCTOR_STATUS.SKIPPED, "Build assets are not present; run the CCR asset build before start."));

  checks.push(errorClassificationSelfCheck()
    ? check("HTTP error classification", DOCTOR_STATUS.PASS, "403, 429, and 5xx categories are available.")
    : check("HTTP error classification", DOCTOR_STATUS.FAIL, "HTTP error classification self-check failed.", "INTERNAL"));
  return checks;
}

export function classifyHttpStatus(status) {
  if (status >= 200 && status < 300) return undefined;
  if (status === 401) return "AUTH_401";
  if (status === 403) return "AUTH_403";
  if (status === 429) return "RATE_LIMIT_429";
  if (status >= 500 && status <= 599) return "UPSTREAM_5XX";
  if (status >= 400 && status <= 499) return "HTTP_4XX";
  if (status >= 300 && status <= 399) return "HTTP_3XX";
  return "HTTP_STATUS";
}

export function formatDoctorReport(report) {
  const lines = [
    "Claude Code Model Orchestrator doctor",
    `Mode: ${report.live ? "LIVE_INTERNAL" : "OFFLINE"}`
  ];
  for (const item of report.checks) {
    const suffix = item.errorType ? ` (${item.errorType})` : "";
    lines.push(`${item.status.padEnd(19)} ${item.name}${suffix} - ${item.detail}`);
  }
  lines.push(
    `Summary: PASS=${report.summary.PASS} FAIL=${report.summary.FAIL} ` +
    `SKIPPED=${report.summary.SKIPPED} UNVERIFIED_INTERNAL=${report.summary.UNVERIFIED_INTERNAL}`
  );
  lines.push(`Overall: ${report.overall}`);
  return `${lines.join("\n")}\n`;
}

export function resolveTimeoutMs(env, explicitValue) {
  const raw = explicitValue ?? env.COMPANY_DOCTOR_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    return { ok: false };
  }
  return { ok: true, value };
}

async function probeLocalModel(target, { fetchImpl, timeoutMs }) {
  const results = [];
  const basic = await requestJson(target, basicCompletionBody(target.modelId), { fetchImpl, timeoutMs });

  if (!basic.receivedResponse) {
    results.push(check(`${target.label} endpoint reachability`, DOCTOR_STATUS.FAIL, detailForError(basic.errorType), basic.errorType));
    results.push(check(`${target.label} permission`, DOCTOR_STATUS.SKIPPED, "Endpoint reachability failed."));
    results.push(check(`${target.label} basic completion`, DOCTOR_STATUS.SKIPPED, "Endpoint reachability failed."));
    results.push(check(`${target.label} streaming`, DOCTOR_STATUS.SKIPPED, "Endpoint reachability failed."));
    results.push(check(`${target.label} single tool call`, DOCTOR_STATUS.SKIPPED, "Endpoint reachability failed."));
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.SKIPPED, "Endpoint reachability failed."));
    return results;
  }

  results.push(check(`${target.label} endpoint reachability`, DOCTOR_STATUS.PASS, "The endpoint returned an HTTP response."));
  if (basic.errorType) {
    results.push(check(`${target.label} permission`, DOCTOR_STATUS.FAIL, detailForError(basic.errorType), basic.errorType));
    results.push(check(`${target.label} basic completion`, DOCTOR_STATUS.FAIL, detailForError(basic.errorType), basic.errorType));
    results.push(check(`${target.label} streaming`, DOCTOR_STATUS.SKIPPED, "Basic model access did not succeed."));
    results.push(check(`${target.label} single tool call`, DOCTOR_STATUS.SKIPPED, "Basic model access did not succeed."));
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.SKIPPED, "Basic model access did not succeed."));
    return results;
  }

  results.push(check(`${target.label} permission`, DOCTOR_STATUS.PASS, "The configured model accepted a request."));
  if (!hasAssistantText(basic.payload)) {
    results.push(check(`${target.label} basic completion`, DOCTOR_STATUS.FAIL, detailForError("PROTOCOL"), "PROTOCOL"));
  } else {
    results.push(check(`${target.label} basic completion`, DOCTOR_STATUS.PASS, "A valid assistant message was returned."));
  }

  const streaming = await requestStreaming(target, streamingCompletionBody(target.modelId), { fetchImpl, timeoutMs });
  if (streaming.errorType) {
    results.push(check(`${target.label} streaming`, DOCTOR_STATUS.FAIL, detailForError(streaming.errorType), streaming.errorType));
    if (isLoadOrUpstreamError(streaming.errorType)) {
      results.push(check(`${target.label} single tool call`, DOCTOR_STATUS.SKIPPED, "Further live calls were stopped after an upstream status error."));
      results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.SKIPPED, "Further live calls were stopped after an upstream status error."));
      return results;
    }
  } else {
    results.push(check(`${target.label} streaming`, DOCTOR_STATUS.PASS, "OpenAI-compatible SSE completed with usage and a terminal event."));
  }

  const toolPrompt = toolCallMessages();
  const toolResponse = await requestJson(target, toolCallBody(target.modelId, toolPrompt), { fetchImpl, timeoutMs });
  if (toolResponse.errorType) {
    results.push(check(`${target.label} single tool call`, DOCTOR_STATUS.FAIL, detailForError(toolResponse.errorType), toolResponse.errorType));
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.SKIPPED, "A valid single tool call was not produced."));
    return results;
  }

  const toolCall = extractDoctorToolCall(toolResponse.payload);
  if (!toolCall) {
    results.push(check(`${target.label} single tool call`, DOCTOR_STATUS.FAIL, detailForError("TOOL_PROTOCOL"), "TOOL_PROTOCOL"));
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.SKIPPED, "A valid single tool call was not produced."));
    return results;
  }

  results.push(check(`${target.label} single tool call`, DOCTOR_STATUS.PASS, "One valid function tool call was returned."));
  const continuation = await requestJson(
    target,
    toolContinuationBody(target.modelId, toolPrompt, toolCall),
    { fetchImpl, timeoutMs }
  );
  if (continuation.errorType) {
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.FAIL, detailForError(continuation.errorType), continuation.errorType));
  } else if (!hasAssistantText(continuation.payload)) {
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.FAIL, detailForError("TOOL_PROTOCOL"), "TOOL_PROTOCOL"));
  } else {
    results.push(check(`${target.label} tool-result continuation`, DOCTOR_STATUS.PASS, "The model continued after a synthetic tool result."));
  }
  return results;
}

async function requestJson(target, body, { fetchImpl, timeoutMs }) {
  const responseResult = await postChat(target, body, { fetchImpl, timeoutMs });
  if (!responseResult.response) return responseResult;
  try {
    const errorType = classifyHttpStatus(responseResult.response.status);
    if (errorType) return { errorType, receivedResponse: true };
    const text = await readLimitedText(responseResult.response, responseResult.signal);
    const payload = JSON.parse(text);
    return { payload, receivedResponse: true };
  } catch {
    return {
      errorType: responseResult.aborted() ? "TIMEOUT" : "PROTOCOL",
      receivedResponse: true
    };
  } finally {
    responseResult.cleanup();
  }
}

async function requestStreaming(target, body, { fetchImpl, timeoutMs }) {
  const responseResult = await postChat(target, body, { fetchImpl, timeoutMs });
  if (!responseResult.response) return responseResult;
  try {
    const errorType = classifyHttpStatus(responseResult.response.status);
    if (errorType) return { errorType, receivedResponse: true };
    const contentType = responseResult.response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      return { errorType: "STREAM_PROTOCOL", receivedResponse: true };
    }
    const inspection = await inspectOpenAiSse(responseResult.response, responseResult.signal);
    if (!inspection.protocolValid) {
      return { errorType: "STREAM_PROTOCOL", receivedResponse: true };
    }
    return inspection.sawUsage
      ? { receivedResponse: true }
      : { errorType: "STREAM_USAGE", receivedResponse: true };
  } catch (error) {
    return {
      errorType: responseResult.aborted()
        ? "TIMEOUT"
        : error instanceof DoctorProtocolError
          ? "STREAM_PROTOCOL"
          : "NETWORK",
      receivedResponse: true
    };
  } finally {
    responseResult.cleanup();
  }
}

async function postChat(target, body, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(openAiChatCompletionsUrl(target.baseUrl), {
      body: JSON.stringify(body),
      headers: providerHeaders(target),
      method: "POST",
      redirect: "manual",
      signal: controller.signal
    });
    return {
      aborted: () => controller.signal.aborted,
      cleanup: () => clearTimeout(timer),
      receivedResponse: true,
      response,
      signal: controller.signal
    };
  } catch {
    clearTimeout(timer);
    return {
      errorType: controller.signal.aborted ? "TIMEOUT" : "NETWORK",
      receivedResponse: false
    };
  }
}

function providerHeaders(target) {
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json"
  };
  if (target.auth === "x-api-key") {
    headers["x-api-key"] = target.apiKey;
  } else {
    headers.authorization = `Bearer ${target.apiKey}`;
  }
  return headers;
}

function openAiChatCompletionsUrl(baseUrl) {
  const url = new URL(baseUrl);
  const pathName = url.pathname.replace(/\/+$/, "");
  if (!/\/chat\/completions$/i.test(pathName)) {
    url.pathname = `${pathName}/chat/completions`.replace(/\/{2,}/g, "/");
  }
  url.search = "";
  url.hash = "";
  return url;
}

function basicCompletionBody(model) {
  return {
    max_tokens: 32,
    messages: [{ role: "user", content: "Reply with the single word OK." }],
    model,
    stream: false,
    temperature: 0
  };
}

function streamingCompletionBody(model) {
  return {
    max_tokens: 32,
    messages: [{ role: "user", content: "Reply with the single word OK." }],
    model,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0
  };
}

function toolCallMessages() {
  return [{ role: "user", content: "Call company_doctor_echo once with value set to OK." }];
}

function toolCallBody(model, messages) {
  return {
    max_tokens: 128,
    messages,
    model,
    stream: false,
    temperature: 0,
    tool_choice: {
      function: { name: "company_doctor_echo" },
      type: "function"
    },
    tools: [doctorToolDefinition()]
  };
}

function toolContinuationBody(model, originalMessages, toolCall) {
  return {
    max_tokens: 64,
    messages: [
      ...originalMessages,
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: toolCall.id,
          type: "function",
          function: {
            arguments: toolCall.arguments,
            name: toolCall.name
          }
        }]
      },
      {
        role: "tool",
        tool_call_id: toolCall.id,
        content: JSON.stringify({ value: "OK" })
      }
    ],
    model,
    stream: false,
    temperature: 0
  };
}

function doctorToolDefinition() {
  return {
    type: "function",
    function: {
      name: "company_doctor_echo",
      description: "Return a short synthetic value for a compatibility check.",
      parameters: {
        additionalProperties: false,
        properties: { value: { type: "string" } },
        required: ["value"],
        type: "object"
      }
    }
  };
}

function hasAssistantText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  return typeof content === "string" && content.trim().length > 0;
}

function extractDoctorToolCall(payload) {
  const calls = payload?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(calls) || calls.length !== 1) return undefined;
  const call = calls[0];
  const id = typeof call?.id === "string" ? call.id.trim() : "";
  const name = typeof call?.function?.name === "string" ? call.function.name.trim() : "";
  const args = call?.function?.arguments;
  if (!id || id.length > 256 || name !== "company_doctor_echo" || typeof args !== "string" || args.length > 16_384) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(args);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  } catch {
    return undefined;
  }
  return { arguments: args, id, name };
}

async function readLimitedText(response, signal) {
  if (!response.body) throw new DoctorProtocolError();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new DoctorProtocolError();
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

async function inspectOpenAiSse(response, signal) {
  if (!response.body) throw new DoctorProtocolError();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let buffer = "";
  let eventData = [];
  let sawDone = false;
  let sawJson = false;
  let sawContent = false;
  let sawUsage = false;

  const consumeEvent = () => {
    if (eventData.length === 0) return;
    const data = eventData.join("\n");
    eventData = [];
    if (data === "[DONE]") {
      sawDone = true;
      return;
    }
    try {
      const payload = JSON.parse(data);
      sawJson = true;
      const content = payload?.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content.length > 0) sawContent = true;
      if (
        payload?.usage &&
        typeof payload.usage === "object" &&
        [payload.usage.prompt_tokens, payload.usage.completion_tokens, payload.usage.total_tokens]
          .some((value) => Number.isFinite(value) && value >= 0)
      ) {
        sawUsage = true;
      }
    } catch {
      throw new DoctorProtocolError();
    }
  };

  const consumeLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      consumeEvent();
    } else if (line.startsWith("data:")) {
      eventData.push(line.slice(5).trimStart());
    }
  };

  try {
    while (true) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new DoctorProtocolError();
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer);
    consumeEvent();
    return { protocolValid: sawJson && sawContent && sawDone, sawUsage };
  } finally {
    reader.releaseLock();
  }
}

function readWithAbort(reader, signal) {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function resolveLocalTargets(definition, env) {
  const missing = new Set();
  const targets = [];
  let index = 0;
  for (const [modelKey, model] of Object.entries(definition.models.models)) {
    if (model.enabled === false || model.category !== "local") continue;
    index += 1;
    const provider = definition.models.providers[model.provider];
    if (!provider || provider.enabled === false) continue;
    const baseUrl = resolveEnvOrLiteral(provider.base_url, provider.base_url_env, env, missing);
    const apiKey = resolveRequiredEnv(provider.api_key_env, env, missing);
    const modelId = resolveEnvOrLiteral(model.model_id, model.model_id_env, env, missing);
    targets.push({
      apiKey,
      auth: provider.auth,
      baseUrl,
      label: safeModelLabel(modelKey, index),
      modelId,
      protocol: provider.protocol
    });
  }

  if (missing.size > 0) {
    return {
      detail: `Missing required environment variables: ${[...missing].sort().join(", ")}`,
      ok: false
    };
  }
  if (targets.some((target) => target.protocol !== "openai_chat_completions")) {
    return { detail: "Live local doctor requires the openai_chat_completions protocol.", ok: false };
  }
  if (targets.some((target) => !isSafeHttpUrl(target.baseUrl))) {
    return { detail: "An internal base URL is invalid.", ok: false };
  }
  return { ok: true, targets };
}

function resolveEnvOrLiteral(literal, envName, env, missing) {
  if (typeof literal === "string" && literal.trim()) return literal.trim();
  return resolveRequiredEnv(envName, env, missing);
}

function resolveRequiredEnv(name, env, missing) {
  const value = typeof env[name] === "string" ? env[name].trim() : "";
  if (!value) missing.add(name);
  return value;
}

function isSafeHttpUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function localModelDescriptors(definition) {
  let index = 0;
  return Object.entries(definition.models.models).flatMap(([modelKey, model]) => {
    if (model.enabled === false || model.category !== "local") return [];
    const provider = definition.models.providers[model.provider];
    if (!provider || provider.enabled === false) return [];
    index += 1;
    return [{ label: safeModelLabel(modelKey, index) }];
  });
}

function safeModelLabel(modelKey, index) {
  const normalized = String(modelKey).toLowerCase();
  if (normalized.includes("glm")) return "GLM";
  if (normalized.includes("gemma")) return "Gemma";
  return `Local model ${index}`;
}

function unverifiedModelChecks(label) {
  return modelCheckNames(label).map((name) =>
    check(name, DOCTOR_STATUS.UNVERIFIED_INTERNAL, "Run with --live inside the internal network to verify."));
}

function skippedModelChecks(label, detail) {
  return modelCheckNames(label).map((name) => check(name, DOCTOR_STATUS.SKIPPED, detail));
}

function modelCheckNames(label) {
  return [
    `${label} endpoint reachability`,
    `${label} permission`,
    `${label} basic completion`,
    `${label} streaming`,
    `${label} single tool call`,
    `${label} tool-result continuation`
  ];
}

function errorClassificationSelfCheck() {
  return classifyHttpStatus(403) === "AUTH_403" &&
    classifyHttpStatus(429) === "RATE_LIMIT_429" &&
    classifyHttpStatus(500) === "UPSTREAM_5XX" &&
    classifyHttpStatus(599) === "UPSTREAM_5XX";
}

function isLoadOrUpstreamError(errorType) {
  return errorType === "AUTH_401" || errorType === "AUTH_403" ||
    errorType === "RATE_LIMIT_429" || errorType === "UPSTREAM_5XX" ||
    errorType === "HTTP_4XX" || errorType === "HTTP_3XX" || errorType === "HTTP_STATUS";
}

function detailForError(errorType) {
  const details = {
    AUTH_401: "Upstream authentication was rejected with HTTP 401.",
    AUTH_403: "Upstream model access was rejected with HTTP 403.",
    HTTP_3XX: "The upstream returned an unsupported redirect.",
    HTTP_4XX: "The upstream returned a non-authentication 4xx status.",
    HTTP_STATUS: "The upstream returned an unexpected HTTP status.",
    NETWORK: "The internal endpoint could not be reached.",
    PROTOCOL: "The completion response was not OpenAI Chat compatible.",
    RATE_LIMIT_429: "The upstream rate limit was reached with HTTP 429.",
    STREAM_PROTOCOL: "The streaming response was not compatible OpenAI SSE.",
    STREAM_USAGE: "The streaming response omitted compatible usage data.",
    TIMEOUT: "The internal request timed out.",
    TOOL_PROTOCOL: "The tool response was not OpenAI function-call compatible.",
    UPSTREAM_5XX: "The upstream returned an HTTP 5xx status."
  };
  return details[errorType] ?? "The compatibility check failed.";
}

function check(name, status, detail, errorType) {
  return {
    detail,
    ...(errorType ? { errorType } : {}),
    name,
    status
  };
}

function finalizeReport({ checks, live }) {
  const summary = {
    FAIL: 0,
    PASS: 0,
    SKIPPED: 0,
    UNVERIFIED_INTERNAL: 0
  };
  for (const item of checks) summary[item.status] += 1;
  const overall = summary.FAIL > 0
    ? DOCTOR_STATUS.FAIL
    : live
      ? DOCTOR_STATUS.PASS
      : DOCTOR_STATUS.UNVERIFIED_INTERNAL;
  return { checks, live, overall, summary };
}
