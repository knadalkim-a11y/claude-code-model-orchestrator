import assert from "node:assert/strict";
import test from "node:test";

import {
  DOCTOR_STATUS,
  classifyHttpStatus,
  formatDoctorReport,
  resolveTimeoutMs,
  runDoctor
} from "../lib/doctor.mjs";

test("offline doctor never calls fetch and marks internal checks unverified", async () => {
  let fetchCalls = 0;
  const report = await runDoctor({
    definition: companyDefinition(),
    env: {},
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("must not run");
    },
    live: false,
    systemChecks: []
  });

  assert.equal(fetchCalls, 0);
  assert.equal(report.overall, DOCTOR_STATUS.UNVERIFIED_INTERNAL);
  assert.equal(findCheck(report, "Internal environment").status, DOCTOR_STATUS.SKIPPED);
  for (const item of report.checks.filter((entry) => /^(GLM|Gemma) /.test(entry.name))) {
    assert.equal(item.status, DOCTOR_STATUS.UNVERIFIED_INTERNAL);
  }
});

test("live doctor validates completion, SSE, a tool call, and tool-result continuation", async () => {
  const sensitiveEndpoint = "https://private-host.invalid/private/v1";
  const sensitiveKey = "internal-secret-key-value";
  const sensitiveModelIds = ["private-glm-model-id", "private-gemma-model-id"];
  let fetchCalls = 0;

  const report = await runDoctor({
    definition: companyDefinition(),
    env: liveEnvironment({ endpoint: sensitiveEndpoint, key: sensitiveKey, modelIds: sensitiveModelIds }),
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      assert.equal(url.toString(), `${sensitiveEndpoint}/chat/completions`);
      assert.equal(init.headers.authorization, `Bearer ${sensitiveKey}`);
      assert.equal(init.redirect, "manual");
      const body = JSON.parse(init.body);
      assert.ok(sensitiveModelIds.includes(body.model));

      if (body.stream === true) return openAiStreamResponse();
      if (body.messages.some((message) => message.role === "tool")) {
        const toolMessage = body.messages.find((message) => message.role === "tool");
        assert.equal(toolMessage.tool_call_id, "doctor-call-1");
        return jsonResponse(chatPayload("private continuation body"));
      }
      if (Array.isArray(body.tools)) {
        return jsonResponse(toolCallPayload());
      }
      return jsonResponse(chatPayload("private completion body"));
    },
    live: true,
    systemChecks: [],
    timeoutMs: 5_000
  });

  assert.equal(fetchCalls, 8);
  assert.equal(report.overall, DOCTOR_STATUS.PASS);
  for (const item of report.checks) assert.notEqual(item.status, DOCTOR_STATUS.FAIL);
  for (const name of [
    "GLM basic completion",
    "GLM streaming",
    "GLM single tool call",
    "GLM tool-result continuation",
    "Gemma basic completion",
    "Gemma streaming",
    "Gemma single tool call",
    "Gemma tool-result continuation"
  ]) {
    assert.equal(findCheck(report, name).status, DOCTOR_STATUS.PASS);
  }

  const output = formatDoctorReport(report);
  for (const secret of [sensitiveEndpoint, "private-host.invalid", sensitiveKey, ...sensitiveModelIds, "private completion body", "private continuation body"]) {
    assert.equal(output.includes(secret), false);
  }
});

for (const [status, classification] of [
  [403, "AUTH_403"],
  [429, "RATE_LIMIT_429"],
  [500, "UPSTREAM_5XX"],
  [599, "UPSTREAM_5XX"]
]) {
  test(`live doctor classifies HTTP ${status} without copying the response body`, async () => {
    const report = await runDoctor({
      definition: companyDefinition({ gemma: false }),
      env: liveEnvironment(),
      fetchImpl: async () => new Response("private upstream diagnostic body", { status }),
      live: true,
      systemChecks: []
    });

    assert.equal(findCheck(report, "GLM endpoint reachability").status, DOCTOR_STATUS.PASS);
    const permission = findCheck(report, "GLM permission");
    assert.equal(permission.status, DOCTOR_STATUS.FAIL);
    assert.equal(permission.errorType, classification);
    assert.equal(report.overall, DOCTOR_STATUS.FAIL);
    assert.equal(formatDoctorReport(report).includes("private upstream diagnostic body"), false);
  });
}

test("live doctor reports only missing variable names and skips requests", async () => {
  const privateEndpoint = "https://hidden.internal.invalid/v1";
  let fetchCalls = 0;
  const report = await runDoctor({
    definition: companyDefinition(),
    env: { INTERNAL_LLM_BASE_URL: privateEndpoint },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("must not run");
    },
    live: true,
    systemChecks: []
  });

  assert.equal(fetchCalls, 0);
  const environment = findCheck(report, "Internal environment");
  assert.equal(environment.status, DOCTOR_STATUS.FAIL);
  assert.match(environment.detail, /INTERNAL_LLM_API_KEY/);
  assert.match(environment.detail, /INTERNAL_GLM_MODEL_ID/);
  assert.match(environment.detail, /INTERNAL_GEMMA_MODEL_ID/);
  assert.equal(formatDoctorReport(report).includes(privateEndpoint), false);
  for (const item of report.checks.filter((entry) => /^(GLM|Gemma) /.test(entry.name))) {
    assert.equal(item.status, DOCTOR_STATUS.SKIPPED);
  }
});

test("live doctor applies the timeout while reading a response body", async () => {
  const report = await runDoctor({
    definition: companyDefinition({ gemma: false }),
    env: liveEnvironment(),
    fetchImpl: async () => new Response(new ReadableStream({ start() {} }), {
      headers: { "content-type": "application/json" },
      status: 200
    }),
    live: true,
    systemChecks: [],
    timeoutMs: 250
  });

  const permission = findCheck(report, "GLM permission");
  assert.equal(permission.status, DOCTOR_STATUS.FAIL);
  assert.equal(permission.errorType, "TIMEOUT");
});

test("streaming requires usage data for telemetry compatibility", async () => {
  const report = await runDoctor({
    definition: companyDefinition({ gemma: false }),
    env: liveEnvironment(),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.stream === true) return openAiStreamResponse({ includeUsage: false });
      if (body.messages.some((message) => message.role === "tool")) return jsonResponse(chatPayload("continued"));
      if (Array.isArray(body.tools)) return jsonResponse(toolCallPayload());
      return jsonResponse(chatPayload("ok"));
    },
    live: true,
    systemChecks: []
  });

  const streaming = findCheck(report, "GLM streaming");
  assert.equal(streaming.status, DOCTOR_STATUS.FAIL);
  assert.equal(streaming.errorType, "STREAM_USAGE");
});

test("network exceptions cannot leak endpoint or key material", async () => {
  const endpoint = "https://sensitive-network-host.invalid/v1";
  const key = "sensitive-network-key";
  const report = await runDoctor({
    definition: companyDefinition({ gemma: false }),
    env: liveEnvironment({ endpoint, key }),
    fetchImpl: async () => {
      throw new Error(`failed ${endpoint} with ${key}`);
    },
    live: true,
    systemChecks: []
  });

  const output = formatDoctorReport(report);
  assert.equal(findCheck(report, "GLM endpoint reachability").errorType, "NETWORK");
  assert.equal(output.includes(endpoint), false);
  assert.equal(output.includes("sensitive-network-host.invalid"), false);
  assert.equal(output.includes(key), false);
});

test("HTTP status and timeout classification are deterministic", () => {
  assert.equal(classifyHttpStatus(200), undefined);
  assert.equal(classifyHttpStatus(401), "AUTH_401");
  assert.equal(classifyHttpStatus(403), "AUTH_403");
  assert.equal(classifyHttpStatus(429), "RATE_LIMIT_429");
  assert.equal(classifyHttpStatus(404), "HTTP_4XX");
  assert.equal(classifyHttpStatus(503), "UPSTREAM_5XX");
  assert.equal(classifyHttpStatus(302), "HTTP_3XX");
  assert.deepEqual(resolveTimeoutMs({}, 250), { ok: true, value: 250 });
  assert.deepEqual(resolveTimeoutMs({}, 120_000), { ok: true, value: 120_000 });
  assert.deepEqual(resolveTimeoutMs({}, 0), { ok: false });
  assert.deepEqual(resolveTimeoutMs({}, "not-a-number"), { ok: false });
});

function companyDefinition({ gemma = true } = {}) {
  return {
    models: {
      providers: {
        internal: {
          api_key_env: "INTERNAL_LLM_API_KEY",
          auth: "bearer",
          base_url_env: "INTERNAL_LLM_BASE_URL",
          ccr_name: "Company Internal",
          enabled: true,
          protocol: "openai_chat_completions"
        }
      },
      models: {
        internal_glm: {
          category: "local",
          display_name: "Internal GLM",
          enabled: true,
          model_id_env: "INTERNAL_GLM_MODEL_ID",
          provider: "internal"
        },
        internal_gemma: {
          category: "local",
          display_name: "Internal Gemma",
          enabled: gemma,
          model_id_env: "INTERNAL_GEMMA_MODEL_ID",
          provider: "internal"
        }
      }
    }
  };
}

function liveEnvironment({
  endpoint = "https://internal.invalid/v1",
  key = "test-secret",
  modelIds = ["test-glm", "test-gemma"]
} = {}) {
  return {
    INTERNAL_GEMMA_MODEL_ID: modelIds[1] ?? "unused-gemma",
    INTERNAL_GLM_MODEL_ID: modelIds[0],
    INTERNAL_LLM_API_KEY: key,
    INTERNAL_LLM_BASE_URL: endpoint
  };
}

function chatPayload(content) {
  return {
    choices: [{ message: { content, role: "assistant" } }],
    id: "doctor-response",
    model: "not-reported"
  };
}

function toolCallPayload() {
  return {
    choices: [{
      message: {
        content: null,
        role: "assistant",
        tool_calls: [{
          function: {
            arguments: JSON.stringify({ value: "private generated argument" }),
            name: "company_doctor_echo"
          },
          id: "doctor-call-1",
          type: "function"
        }]
      }
    }]
  };
}

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json" },
    status: 200
  });
}

function openAiStreamResponse({ includeUsage = true } = {}) {
  const encoder = new TextEncoder();
  const chunks = [
    "data: {\"choices\":[{\"delta\":{\"content\":\"O\"}}]}\n",
    "\n",
    "data: {\"choices\":[{\"delta\":{\"content\":\"K\"},\"finish_reason\":null}]}\n\n",
    ...(includeUsage ? ["data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\n"] : []),
    "data: [DONE]\n\n"
  ];
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  }), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
    status: 200
  });
}

function findCheck(report, name) {
  const item = report.checks.find((entry) => entry.name === name);
  assert.ok(item, `missing doctor check: ${name}`);
  return item;
}
