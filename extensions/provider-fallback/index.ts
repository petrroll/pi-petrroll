import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Settings key, in `<agentDir>/settings.json` or `<project>/.pi/settings.json`:
 *
 * ```json
 * "providerFallback": {
 *   "fallbacks": { "anthropic": "radius" },
 *   "restoreAfterMinutes": 30
 * }
 * ```
 *
 * A fallback is a provider name (same model ID) or `{ "provider": "radius", "models": { "<from-id>": "<to-id>" } }`.
 */
export const SETTINGS_KEY = "providerFallback";

export const DEFAULT_ERROR_PATTERN = "\\b429\\b|rate[ _-]?limit";
export const DEFAULT_RESTORE_AFTER_MINUTES = 30;

export interface FallbackTarget {
  provider: string;
  models?: Record<string, string>;
}

export interface FallbackConfig {
  fallbacks: Record<string, FallbackTarget>;
  errorPattern: RegExp;
  /** 0 disables automatic restore. */
  restoreAfterMs: number;
}

export function parseConfig(raw: unknown): FallbackConfig {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fallbacks: Record<string, FallbackTarget> = {};
  const rawFallbacks = value.fallbacks && typeof value.fallbacks === "object" ? (value.fallbacks as Record<string, unknown>) : {};
  for (const [from, target] of Object.entries(rawFallbacks)) {
    if (typeof target === "string" && target.trim()) {
      fallbacks[from] = { provider: target.trim() };
    } else if (target && typeof target === "object" && typeof (target as FallbackTarget).provider === "string") {
      const { provider, models } = target as FallbackTarget;
      fallbacks[from] = {
        provider,
        models: models && typeof models === "object" ? Object.fromEntries(Object.entries(models).filter(([, v]) => typeof v === "string")) : undefined,
      };
    }
  }
  let errorPattern = new RegExp(DEFAULT_ERROR_PATTERN, "i");
  if (typeof value.errorPattern === "string" && value.errorPattern) {
    try {
      errorPattern = new RegExp(value.errorPattern, "i");
    } catch {
      // Keep the default on an invalid pattern.
    }
  }
  const minutes = typeof value.restoreAfterMinutes === "number" && Number.isFinite(value.restoreAfterMinutes) && value.restoreAfterMinutes >= 0
    ? value.restoreAfterMinutes
    : DEFAULT_RESTORE_AFTER_MINUTES;
  return { fallbacks, errorPattern, restoreAfterMs: minutes * 60_000 };
}

function readJson(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Effective `providerFallback` settings: project values override global ones key by key. */
export function loadRawSettings(pi: ExtensionAPI, cwd: string): unknown {
  const getSettings = (pi as { getSettings?: () => Record<string, unknown> }).getSettings;
  if (typeof getSettings === "function") return getSettings.call(pi)?.[SETTINGS_KEY];
  // Older Pi versions: merge the two settings files ourselves.
  const global = readJson(join(getAgentDir(), "settings.json"))[SETTINGS_KEY] as Record<string, unknown> | undefined;
  const project = readJson(join(cwd, CONFIG_DIR_NAME, "settings.json"))[SETTINGS_KEY] as Record<string, unknown> | undefined;
  if (!global && !project) return undefined;
  return {
    ...global,
    ...project,
    fallbacks: { ...(global?.fallbacks as object | undefined), ...(project?.fallbacks as object | undefined) },
  };
}

interface AssistantLike {
  role: string;
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
}

export function isFallbackError(message: AssistantLike, config: FallbackConfig): boolean {
  return message.role === "assistant"
    && message.stopReason === "error"
    && typeof message.errorMessage === "string"
    && config.errorPattern.test(message.errorMessage);
}

interface Switched {
  from: { provider: string; id: string };
  to: { provider: string; id: string };
  at: number;
}

export default function (pi: ExtensionAPI) {
  let config = parseConfig(undefined);
  let pending: { provider: string; id: string; error: string } | undefined;
  let switched: Switched | undefined;
  let switching = false;

  const reload = (ctx: ExtensionContext) => {
    config = parseConfig(loadRawSettings(pi, ctx.cwd));
  };

  const setModel = async (ctx: ExtensionContext, provider: string, id: string): Promise<boolean> => {
    const model = ctx.modelRegistry.find(provider, id);
    if (!model) return false;
    switching = true;
    try {
      return await pi.setModel(model);
    } catch {
      return false;
    } finally {
      switching = false;
    }
  };

  const restore = async (ctx: ExtensionContext, reason: string): Promise<boolean> => {
    if (!switched) return false;
    const { from } = switched;
    const ok = await setModel(ctx, from.provider, from.id);
    if (ok) {
      switched = undefined;
      ctx.ui.notify(`Provider fallback: back on ${from.provider}/${from.id} (${reason}).`, "info");
    }
    return ok;
  };

  pi.on("session_start", async (_event, ctx) => {
    reload(ctx);
    pending = undefined;
    switched = undefined;
  });

  // A manual model change ends fallback tracking.
  pi.on("model_select", async () => {
    if (!switching) switched = undefined;
  });

  pi.on("message_end", async (event) => {
    const message = event.message as AssistantLike;
    if (message.role !== "assistant" || !message.provider || !message.model) return;
    if (!config.fallbacks[message.provider] || !isFallbackError(message, config)) return;
    pending = { provider: message.provider, id: message.model, error: message.errorMessage ?? "" };
  });

  // Switch after the run ends, before Pi's automatic retry starts, so the retry goes to the fallback.
  pi.on("agent_end", async (_event, ctx) => {
    const failed = pending;
    pending = undefined;
    if (!failed) return;
    // Only switch when the failing provider is still the selected one.
    if (ctx.model?.provider !== failed.provider) return;
    const visited = new Set<string>([failed.provider]);
    let target = config.fallbacks[failed.provider];
    while (target) {
      const id = target.models?.[failed.id] ?? failed.id;
      if (await setModel(ctx, target.provider, id)) {
        // Remember the original model across a chain of fallbacks.
        const origin = switched?.from ?? { provider: failed.provider, id: failed.id };
        switched = { from: origin, to: { provider: target.provider, id }, at: Date.now() };
        ctx.ui.notify(`Provider fallback: ${failed.provider} is rate limited, switched to ${target.provider}/${id}.`, "warning");
        return;
      }
      // Target unavailable (unknown model or no credentials): try its own fallback.
      if (visited.has(target.provider)) break;
      visited.add(target.provider);
      target = config.fallbacks[target.provider];
    }
    ctx.ui.notify(`Provider fallback: ${failed.provider} is rate limited, but no fallback model for ${failed.id} is available.`, "error");
  });

  // Prefer the primary again on a new prompt once the cooldown has passed.
  pi.on("before_agent_start", async (_event, ctx) => {
    if (!switched || config.restoreAfterMs <= 0) return;
    if (Date.now() - switched.at < config.restoreAfterMs) return;
    await restore(ctx, "cooldown elapsed");
  });

  pi.registerCommand("provider-fallback", {
    description: "Show provider fallback status, or `restore` to switch back to the primary provider now",
    handler: async (args, ctx) => {
      reload(ctx);
      if (args.trim() === "restore") {
        if (!switched) ctx.ui.notify("Provider fallback: not currently on a fallback.", "info");
        else if (!(await restore(ctx, "restored manually"))) ctx.ui.notify(`Provider fallback: could not switch back to ${switched.from.provider}/${switched.from.id}.`, "error");
        return;
      }
      const rules = Object.entries(config.fallbacks).map(([from, to]) => `${from} → ${to.provider}`).join(", ") || "none configured";
      const restoreText = config.restoreAfterMs > 0 ? `restore after ${config.restoreAfterMs / 60_000} min` : "no automatic restore";
      const state = switched
        ? `on fallback ${switched.to.provider}/${switched.to.id} since ${new Date(switched.at).toLocaleTimeString()} (from ${switched.from.provider}/${switched.from.id})`
        : "on primary";
      ctx.ui.notify(`Provider fallback: ${rules}; ${restoreText}; ${state}.`, "info");
    },
  });
}
