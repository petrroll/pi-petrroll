import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isFallbackError, parseConfig } from "../extensions/provider-fallback/index.ts";

const RATE_LIMIT = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_011ChZi2A3TYN3nA1Cvi8Pyn"}';

test("parseConfig accepts provider names and model maps", () => {
  const config = parseConfig({
    fallbacks: { anthropic: "radius", openai: { provider: "azure", models: { "gpt-5": "gpt-5-azure" } }, bad: 3 },
    restoreAfterMinutes: 0,
  });
  assert.deepEqual(config.fallbacks, { anthropic: { provider: "radius" }, openai: { provider: "azure", models: { "gpt-5": "gpt-5-azure" } } });
  assert.equal(config.restoreAfterMs, 0);
  assert.equal(parseConfig(undefined).restoreAfterMs, 30 * 60_000);
});

test("isFallbackError matches Anthropic 429 rate limit errors only", () => {
  const config = parseConfig({});
  assert.equal(isFallbackError({ role: "assistant", stopReason: "error", errorMessage: RATE_LIMIT }, config), true);
  assert.equal(isFallbackError({ role: "assistant", stopReason: "error", errorMessage: "500 internal error" }, config), false);
  assert.equal(isFallbackError({ role: "assistant", stopReason: "stop", errorMessage: RATE_LIMIT }, config), false);
});

test("a 429 on the primary provider retries on the configured fallback provider", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-petrroll-fallback-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const providerFallback = { fallbacks: { anthropic: { provider: "openai", models: { "claude-sonnet-4-5": "gpt-5" } } } };
  // Older Pi reads the settings file; newer Pi exposes the in-memory settings via pi.getSettings().
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ providerFallback }));
  try {
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    await modelRuntime.setRuntimeApiKey("anthropic", "test-only");
    await modelRuntime.setRuntimeApiKey("openai", "test-only");
    const primary = modelRuntime.getModel("anthropic", "claude-sonnet-4-5")!;
    assert.ok(primary);
    assert.ok(modelRuntime.getModel("openai", "gpt-5"));
    const requests: string[] = [];
    modelRuntime.streamSimple = (model: Model<any>) => {
      requests.push(`${model.provider}/${model.id}`);
      const failed = model.provider === "anthropic";
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: failed ? [] : [{ type: "text", text: "Answered by fallback." }],
        stopReason: failed ? "error" : "stop",
        ...(failed ? { errorMessage: RATE_LIMIT } : {}),
        timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (failed) stream.push({ type: "error", reason: "error", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    };
    const services = await createAgentSessionServices({
      cwd, agentDir, modelRuntime,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, providerFallback } as never),
      resourceLoaderOptions: {
        noExtensions: true,
        additionalExtensionPaths: [resolve("extensions/provider-fallback/index.ts")],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
      },
    });
    const { session, extensionsResult } = await createAgentSessionFromServices({
      services, sessionManager: SessionManager.inMemory(cwd), model: primary,
    });
    assert.deepEqual(extensionsResult.errors, []);
    const notices: string[] = [];
    await session.bindExtensions({
      mode: "tui",
      uiContext: { notify: (message: string) => notices.push(message) } as never,
      onError: (error) => assert.fail(error.error),
    });
    await session.prompt("hello");
    await session.waitForIdle?.();
    assert.deepEqual(requests, ["anthropic/claude-sonnet-4-5", "openai/gpt-5"]);
    assert.equal(session.model?.provider, "openai");
    const last = [...session.messages].reverse().find((m) => m.role === "assistant") as AssistantMessage;
    assert.equal(last.stopReason, "stop");
    assert.ok(notices.some((n) => n.includes("switched to openai/gpt-5")), JSON.stringify(notices));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
