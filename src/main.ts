#!/usr/bin/env node

import { join, resolve } from "path";
import { MattermostBot, type BridgeHandler, type MattermostEvent } from "./mattermost.js";
import { ChannelStore } from "./store.js";
import { createRunners } from "./runners/index.js";
import { AutoRouter } from "./router.js";
import type { EngineId, EngineOverrides } from "./model.js";
import { ProgressRenderer } from "./progress.js";
import { appendSession, listSessions, type SessionEntry } from "./sessions.js";
import {
  loadChannelPrefs,
  resolveDefaultEngine,
  resolveEngineOverrides,
  resolveOverrideValue,
  resolveTriggerMode,
  updateChannelPrefs,
  updateThreadPrefs,
  type TriggerMode,
} from "./prefs.js";
import { logInfo, logWarn } from "./log.js";
import { getAuthPath, saveOAuthCredentials } from "./oauth/auth-store.js";
import { finishOpenAICodexLogin, startOpenAICodexLogin, type OpenAICodexLoginState } from "./oauth/openai-codex.js";
import type { OAuthProvider } from "./oauth/types.js";
import {
  finishGitHubCopilotLogin,
  startGitHubCopilotDeviceFlow,
  type GitHubCopilotDevice,
} from "./oauth/github-copilot.js";

interface ParsedArgs {
  workingDir?: string;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  let workingDir: string | undefined;

  for (const arg of args) {
    if (!arg.startsWith("-")) {
      workingDir = arg;
    }
  }

  return { workingDir: workingDir ? resolve(workingDir) : undefined };
}

function parseAllowedUsers(value?: string): Set<string> | null {
  if (!value) return null;
  const tokens = value
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => token.replace(/^@/, "").toLowerCase());
  return tokens.length > 0 ? new Set(tokens) : null;
}

const parsed = parseArgs();
if (!parsed.workingDir) {
  console.error("Usage: yummy <working-directory>");
  process.exit(1);
}

const workingDir = parsed.workingDir;
const MM_URL = process.env.YUMMY_URL || process.env.MM_URL;
const MM_TOKEN = process.env.YUMMY_TOKEN || process.env.MM_TOKEN;
const ALLOWED_USERS = parseAllowedUsers(process.env.YUMMY_ALLOWED_USERS);

if (!MM_URL || !MM_TOKEN) {
  console.error("Missing env: YUMMY_URL/YUMMY_TOKEN (or MM_URL/MM_TOKEN)");
  process.exit(1);
}

const defaultEngine = ((process.env.YUMMY_DEFAULT_ENGINE || "pi") as EngineId) === "codex" ? "codex" : "pi";
const SESSION_LIST_LIMIT = 20;
const ENGINE_IDS: EngineId[] = ["pi", "codex"];
const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

const runners = createRunners();
const router = new AutoRouter(runners, defaultEngine);
const store = new ChannelStore({ workingDir, baseUrl: MM_URL, token: MM_TOKEN });

const running = new Map<string, { abort: AbortController }>();
type PendingLogin =
  | { provider: "openai-codex"; state: OpenAICodexLoginState }
  | { provider: "github-copilot"; device: GitHubCopilotDevice; abort: AbortController };
const pendingLogins = new Map<string, PendingLogin>();

type CommandId = "login" | "sessions" | "model" | "reasoning" | "agent" | "trigger";

const COMMANDS = new Set<CommandId>(["login", "sessions", "model", "reasoning", "agent", "trigger"]);

type Scope = "channel" | "thread";

function splitCommandArgs(text?: string): string[] {
  if (!text) return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.split(/\s+/);
}

function normalizeEngineId(value?: string): EngineId | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "pi" || normalized === "codex") return normalized;
  return null;
}

function normalizeReasoningLevel(value?: string): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "none") return "off";
  if (!REASONING_LEVELS.includes(normalized)) return null;
  return normalized;
}

function normalizeTriggerMode(value?: string): TriggerMode | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "mention" || normalized === "mentions") return "mentions";
  if (normalized === "all" || normalized === "any") return "all";
  return null;
}

function isClearValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === "clear" || normalized === "reset" || normalized === "default" || normalized === "unset";
}

function parseEnginePrefix(text: string): { engine: EngineId; prompt: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines[0] || "";
  const tokens = firstLine.trim().split(/\s+/);
  if (!tokens.length) return null;
  const firstToken = tokens[0];
  if (!firstToken.startsWith("/")) return null;
  const raw = firstToken.slice(1).toLowerCase();
  if (raw !== "pi" && raw !== "codex") return null;
  let argsText = firstLine.slice(firstToken.length).trim();
  if (lines.length > 1) {
    const tail = lines.slice(1).join("\n").trim();
    argsText = [argsText, tail].filter(Boolean).join("\n");
  }
  return { engine: raw as EngineId, prompt: argsText };
}

function formatOverrideValue(value?: string): string {
  return value ? `\`${value}\`` : "_inherit_";
}

function setEngineOverride(
  engines: Partial<Record<EngineId, EngineOverrides>> | undefined,
  engine: EngineId,
  key: keyof EngineOverrides,
  value: string | null,
): Partial<Record<EngineId, EngineOverrides>> | undefined {
  const next: Partial<Record<EngineId, EngineOverrides>> = { ...(engines || {}) };
  const current: EngineOverrides = { ...(next[engine] || {}) };
  if (value == null) {
    delete current[key];
  } else {
    current[key] = value;
  }
  if (Object.keys(current).length > 0) {
    next[engine] = current;
  } else {
    delete next[engine];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function parseLeadingCommand(text: string): { command: CommandId; argsText: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines[0] || "";
  const tokens = firstLine.trim().split(/\s+/);
  if (!tokens.length || !tokens[0]) return null;
  const rawCommand = tokens[0].startsWith("/") ? tokens[0].slice(1) : tokens[0];
  const command = rawCommand.toLowerCase() as CommandId;
  if (!COMMANDS.has(command)) return null;
  let argsText = firstLine.slice(tokens[0].length).trim();
  if (lines.length > 1) {
    const tail = lines.slice(1).join("\n").trim();
    argsText = [argsText, tail].filter(Boolean).join("\n");
  }
  return { command, argsText };
}

function parseResumeCommand(text: string): { index?: number; prompt: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length === 0) return null;
  const firstLine = lines[0].trim();
  if (!firstLine) return null;
  const tokens = firstLine.split(/\s+/);
  const command = tokens[0].toLowerCase();
  if (command !== "/resume" && command !== "resume" && command !== "/session" && command !== "session") {
    return null;
  }

  let index: number | undefined;
  let restTokens = tokens.slice(1);
  if (restTokens.length > 0 && /^\d+$/.test(restTokens[0])) {
    index = Number.parseInt(restTokens[0], 10);
    restTokens = restTokens.slice(1);
  }
  const restFirst = restTokens.join(" ").trim();
  const tail = lines.slice(1).join("\n").trim();
  const prompt = [restFirst, tail].filter(Boolean).join("\n");

  return { index, prompt };
}

function buildPrompt(base: string, attachments: { local: string }[]): string {
  if (!attachments.length) return base;
  const list = attachments.map((a) => a.local).join("\n");
  return `${base}\n\nAttachments:\n${list}`.trim();
}

async function renderSessions(channelDir: string): Promise<string> {
  const entries = listSessions(channelDir, SESSION_LIST_LIMIT);
  if (entries.length === 0) return "_No sessions yet._";
  const lines = entries.map((entry, index) => {
    const date = entry.date.split("T")[0];
    return `${index + 1}. ${entry.engine} • ${date} • ${entry.resumeLine}`;
  });
  return `**Sessions**\n${lines.join("\n")}`;
}

function selectSession(
  entries: SessionEntry[],
  options: { index?: number; threadId?: string | null },
): SessionEntry | null {
  if (entries.length === 0) return null;
  if (options.index != null) {
    const idx = options.index - 1;
    if (idx < 0 || idx >= entries.length) return null;
    return entries[idx];
  }
  if (options.threadId !== undefined) {
    const target = options.threadId ?? null;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if ((entry.threadId ?? null) === target) {
        return entry;
      }
    }
  }
  return entries[entries.length - 1];
}

function sessionKeyFor(event: MattermostEvent): string {
  const threadKey = event.rootId || event.channel;
  return `${event.channel}:${threadKey}`;
}

function normalizeProvider(input?: string): OAuthProvider | null {
  if (!input) return null;
  if (input === "openai-codex" || input === "codex") return "openai-codex";
  if (input === "github-copilot" || input === "copilot" || input === "gh-copilot") return "github-copilot";
  return null;
}

async function handleLoginStart(
  event: MattermostEvent,
  bot: MattermostBot,
  key: string,
  providerInput?: string,
  providerArg?: string,
): Promise<void> {
  if (pendingLogins.has(key)) {
    await bot.postMessage(
      event.channel,
      "_Login already in progress. Reply with the redirect URL or `cancel`._",
      event.rootId ? { rootId: event.rootId } : undefined,
    );
    return;
  }

  const provider = normalizeProvider(providerInput);
  if (!provider) {
    await bot.postMessage(
      event.channel,
      "_Login provider not supported. Try `/login openai-codex` or `/login github-copilot`._",
      event.rootId ? { rootId: event.rootId } : undefined,
    );
    return;
  }

  if (provider === "openai-codex") {
    const state = startOpenAICodexLogin();
    pendingLogins.set(key, { provider, state });

    const message = [
      "**OpenAI Codex login**",
      "1. Open this URL in your browser:",
      state.url,
      "2. After login, paste the full redirect URL (or just the code) in this thread.",
      "3. Reply `cancel` to abort.",
    ].join("\n");

    await bot.postMessage(event.channel, message, event.rootId ? { rootId: event.rootId } : undefined);
    return;
  }

  try {
    const device = await startGitHubCopilotDeviceFlow(providerArg);
    const abort = new AbortController();
    pendingLogins.set(key, { provider, device, abort });

    const message = [
      "**GitHub Copilot login**",
      `1. Open this URL in your browser: ${device.verificationUri}`,
      `2. Enter code: ${device.userCode}`,
      "3. Wait for confirmation here (or reply `cancel` to abort).",
    ].join("\n");

    await bot.postMessage(event.channel, message, event.rootId ? { rootId: event.rootId } : undefined);

    void (async () => {
      try {
        const credentials = await finishGitHubCopilotLogin(device, abort.signal);
        saveOAuthCredentials(provider, credentials);
        pendingLogins.delete(key);
        await bot.postMessage(
          event.channel,
          `Logged in to github-copilot. Credentials saved to \`${getAuthPath()}\`.`,
          event.rootId ? { rootId: event.rootId } : undefined,
        );
      } catch (err) {
        pendingLogins.delete(key);
        await bot.postMessage(
          event.channel,
          `_Login failed: ${err instanceof Error ? err.message : "unknown error"}_. Reply \`/login github-copilot\` to retry.`,
          event.rootId ? { rootId: event.rootId } : undefined,
        );
      }
    })();
  } catch (err) {
    await bot.postMessage(
      event.channel,
      `_Login failed: ${err instanceof Error ? err.message : "unknown error"}_.`,
      event.rootId ? { rootId: event.rootId } : undefined,
    );
  }
}

async function handleLoginResponse(event: MattermostEvent, bot: MattermostBot, key: string): Promise<void> {
  const pending = pendingLogins.get(key);
  if (!pending) return;

  if (pending.provider === "github-copilot") {
    await bot.postMessage(
      event.channel,
      "_Login in progress. Complete the browser step or reply `cancel` to abort._",
      event.rootId ? { rootId: event.rootId } : undefined,
    );
    return;
  }

  const text = event.text.trim();
  if (!text) {
    await bot.postMessage(
      event.channel,
      "_Paste the redirect URL or authorization code, or reply `cancel`._",
      event.rootId ? { rootId: event.rootId } : undefined,
    );
    return;
  }

  const lower = text.toLowerCase();
  if (lower === "cancel" || lower === "/cancel") {
    pendingLogins.delete(key);
    await bot.postMessage(
      event.channel,
      "_Login cancelled._",
      event.rootId ? { rootId: event.rootId } : undefined,
    );
    return;
  }

  try {
    const credentials = await finishOpenAICodexLogin(pending.state, text);
    saveOAuthCredentials(pending.provider, credentials);
    pendingLogins.delete(key);
    await bot.postMessage(
      event.channel,
      `Logged in to openai-codex. Credentials saved to \`${getAuthPath()}\`.\nSet \`YUMMY_PI_PROVIDER=openai-codex\` and a Codex model (e.g. \`YUMMY_PI_MODEL=gpt-5.1-codex-max\`).`,
      event.rootId ? { rootId: event.rootId } : undefined,
    );
  } catch (err) {
    await bot.postMessage(
      event.channel,
      `_Login failed: ${err instanceof Error ? err.message : "unknown error"}_. Reply with the redirect URL again or \`cancel\`.`,
      event.rootId ? { rootId: event.rootId } : undefined,
    );
  }
}

function shouldTriggerEvent(event: MattermostEvent): boolean {
  const key = sessionKeyFor(event);
  if (pendingLogins.has(key)) return true;
  if (event.isDirect) return true;
  if (event.replyToBot) return true;
  const prefs = loadChannelPrefs(workingDir, event.channel);
  const triggerMode = resolveTriggerMode(prefs, event.rootId ?? null, "mentions");
  if (triggerMode === "all") return true;
  return event.isMention;
}

const handler: BridgeHandler = {
  isRunning(key: string): boolean {
    return running.has(key);
  },

  shouldHandle(event: MattermostEvent): boolean {
    return shouldTriggerEvent(event);
  },

  async handleCancel(key: string, bot: MattermostBot): Promise<void> {
    const pending = pendingLogins.get(key);
    if (pending) {
      if (pending.provider === "github-copilot") {
        pending.abort.abort();
      }
      pendingLogins.delete(key);
      await bot.postMessage(key.split(":")[0], "_Login cancelled._");
      return;
    }
    const active = running.get(key);
    if (!active) {
      await bot.postMessage(key.split(":")[0], "_Nothing running._");
      return;
    }
    active.abort.abort();
  },

  async handleEvent(event: MattermostEvent, bot: MattermostBot): Promise<void> {
    const key = sessionKeyFor(event);
    if (pendingLogins.has(key)) {
      await handleLoginResponse(event, bot, key);
      return;
    }

    if (!shouldTriggerEvent(event)) {
      return;
    }

    const channelDir = store.getChannelDir(event.channel);
    const threadId = event.rootId ?? null;
    const scope: Scope = threadId ? "thread" : "channel";
    const scopeLabel = scope === "thread" ? "thread" : "channel";
    const replyOptions = event.rootId ? { rootId: event.rootId } : undefined;

    const prefs = loadChannelPrefs(workingDir, event.channel);
    const effectiveDefaultEngine = resolveDefaultEngine(prefs, threadId, defaultEngine);

    const setDefaultEngine = (value: EngineId | null): void => {
      if (scope === "thread" && threadId) {
        updateThreadPrefs(workingDir, event.channel, threadId, (threadPrefs) => {
          const next = { ...threadPrefs };
          if (value) {
            next.defaultEngine = value;
          } else {
            delete next.defaultEngine;
          }
          return next;
        });
        return;
      }
      updateChannelPrefs(workingDir, event.channel, (channelPrefs) => {
        const next = { ...channelPrefs };
        if (value) {
          next.defaultEngine = value;
        } else {
          delete next.defaultEngine;
        }
        return next;
      });
    };

    const setTriggerMode = (value: TriggerMode | null): void => {
      if (scope === "thread" && threadId) {
        updateThreadPrefs(workingDir, event.channel, threadId, (threadPrefs) => {
          const next = { ...threadPrefs };
          if (value) {
            next.triggerMode = value;
          } else {
            delete next.triggerMode;
          }
          return next;
        });
        return;
      }
      updateChannelPrefs(workingDir, event.channel, (channelPrefs) => {
        const next = { ...channelPrefs };
        if (value) {
          next.triggerMode = value;
        } else {
          delete next.triggerMode;
        }
        return next;
      });
    };

    const setOverrideValue = (engine: EngineId, key: keyof EngineOverrides, value: string | null): void => {
      const applyOverrides = <T extends { engines?: Partial<Record<EngineId, EngineOverrides>> }>(prefsToUpdate: T): T => {
        const next = { ...prefsToUpdate };
        const updatedEngines = setEngineOverride(next.engines, engine, key, value);
        if (updatedEngines) {
          next.engines = updatedEngines;
        } else {
          delete next.engines;
        }
        return next;
      };

      if (scope === "thread" && threadId) {
        updateThreadPrefs(workingDir, event.channel, threadId, (threadPrefs) => applyOverrides(threadPrefs));
        return;
      }
      updateChannelPrefs(workingDir, event.channel, (channelPrefs) => applyOverrides(channelPrefs));
    };

    const trimmedText = event.text.trim();
    const resumeCommand = parseResumeCommand(trimmedText);

    if (!resumeCommand) {
      const commandMatch = parseLeadingCommand(trimmedText);
      if (commandMatch) {
        const args = splitCommandArgs(commandMatch.argsText);
        if (commandMatch.command === "sessions") {
          const text = await renderSessions(channelDir);
          await bot.postMessage(event.channel, text, replyOptions);
          return;
        }

        if (commandMatch.command === "login") {
          const provider = args[0]?.toLowerCase();
          const providerArg = args[1];
          await handleLoginStart(event, bot, key, provider, providerArg);
          return;
        }

        if (commandMatch.command === "agent") {
          const requested = args[0];
          if (!requested) {
            const current =
              scope === "thread" && threadId ? prefs.threads?.[threadId]?.defaultEngine : prefs.defaultEngine;
            const effective = resolveDefaultEngine(prefs, threadId, defaultEngine);
            await bot.postMessage(
              event.channel,
              `Default engine (${scopeLabel}): ${formatOverrideValue(current)} (effective: \`${effective}\`).`,
              replyOptions,
            );
            return;
          }
          if (isClearValue(requested)) {
            setDefaultEngine(null);
            await bot.postMessage(event.channel, `Default engine (${scopeLabel}) cleared.`, replyOptions);
            return;
          }
          const engine = normalizeEngineId(requested);
          if (!engine) {
            await bot.postMessage(event.channel, "_Unknown engine. Use `/agent pi` or `/agent codex`._", replyOptions);
            return;
          }
          setDefaultEngine(engine);
          await bot.postMessage(event.channel, `Default engine (${scopeLabel}) set to \`${engine}\`.`, replyOptions);
          return;
        }

        if (commandMatch.command === "model") {
          let engine = normalizeEngineId(args[0]);
          const valueTokens = engine ? args.slice(1) : args;
          if (!engine) {
            engine = effectiveDefaultEngine;
          }
          const rawValue = valueTokens.join(" ").trim();
          if (!rawValue) {
            const current = resolveOverrideValue(prefs, engine, "model", threadId);
            await bot.postMessage(
              event.channel,
              `Model override (${scopeLabel}, \`${engine}\`): ${formatOverrideValue(current)}.`,
              replyOptions,
            );
            return;
          }
          if (isClearValue(rawValue)) {
            setOverrideValue(engine, "model", null);
            await bot.postMessage(event.channel, `Model override (${scopeLabel}, \`${engine}\`) cleared.`, replyOptions);
            return;
          }
          setOverrideValue(engine, "model", rawValue);
          await bot.postMessage(
            event.channel,
            `Model override (${scopeLabel}, \`${engine}\`) set to \`${rawValue}\`.`,
            replyOptions,
          );
          return;
        }

        if (commandMatch.command === "reasoning") {
          let engine = normalizeEngineId(args[0]);
          const valueTokens = engine ? args.slice(1) : args;
          if (!engine) {
            engine = effectiveDefaultEngine;
          }
          const rawValue = valueTokens.join(" ").trim();
          if (!rawValue) {
            const current = resolveOverrideValue(prefs, engine, "reasoning", threadId);
            await bot.postMessage(
              event.channel,
              `Reasoning override (${scopeLabel}, \`${engine}\`): ${formatOverrideValue(current)}.`,
              replyOptions,
            );
            return;
          }
          if (isClearValue(rawValue)) {
            setOverrideValue(engine, "reasoning", null);
            await bot.postMessage(event.channel, `Reasoning override (${scopeLabel}, \`${engine}\`) cleared.`, replyOptions);
            return;
          }
          const normalized = normalizeReasoningLevel(rawValue);
          if (!normalized) {
            await bot.postMessage(
              event.channel,
              `_Reasoning must be one of: ${REASONING_LEVELS.join(", ")} (or \`clear\`)._`,
              replyOptions,
            );
            return;
          }
          setOverrideValue(engine, "reasoning", normalized);
          await bot.postMessage(
            event.channel,
            `Reasoning override (${scopeLabel}, \`${engine}\`) set to \`${normalized}\`.`,
            replyOptions,
          );
          return;
        }

        if (commandMatch.command === "trigger") {
          const requested = args[0];
          if (!requested) {
            const current =
              scope === "thread" && threadId ? prefs.threads?.[threadId]?.triggerMode : prefs.triggerMode;
            const effective = resolveTriggerMode(prefs, threadId, "mentions");
            await bot.postMessage(
              event.channel,
              `Trigger mode (${scopeLabel}): ${formatOverrideValue(current)} (effective: \`${effective}\`).`,
              replyOptions,
            );
            return;
          }
          if (isClearValue(requested)) {
            setTriggerMode(null);
            await bot.postMessage(event.channel, `Trigger mode (${scopeLabel}) cleared.`, replyOptions);
            return;
          }
          const mode = normalizeTriggerMode(requested);
          if (!mode) {
            await bot.postMessage(event.channel, "_Trigger mode must be `mentions` or `all`._", replyOptions);
            return;
          }
          setTriggerMode(mode);
          await bot.postMessage(event.channel, `Trigger mode (${scopeLabel}) set to \`${mode}\`.`, replyOptions);
          return;
        }
      }
    }

    if (running.has(key)) {
      const mention = event.botUserName ? `@${event.botUserName}` : "@yummy";
      const message = event.isDirect
        ? "_Already working. Say `cancel` to stop._"
        : `_Already working. Say \`${mention} cancel\` to stop._`;
      await bot.postMessage(event.channel, message, replyOptions);
      return;
    }

    let resume = router.resolveResume(event.text, event.replyText || null);
    let engineOverride: EngineId | undefined;
    let effectivePrompt = trimmedText;
    if (resumeCommand) {
      const entries = listSessions(channelDir, SESSION_LIST_LIMIT);
      const selected = selectSession(entries, { index: resumeCommand.index, threadId: event.rootId ?? null });
      if (!selected) {
        const suffix = resumeCommand.index ? `(#${resumeCommand.index})` : "(latest)";
        await bot.postMessage(
          event.channel,
          `_No session found ${suffix}. Use \`/sessions\` to list resumes._`,
          replyOptions,
        );
        return;
      }
      resume = selected.resumeToken;
      effectivePrompt = resumeCommand.prompt || "continue";
    } else {
      const enginePrefix = parseEnginePrefix(trimmedText);
      if (enginePrefix) {
        engineOverride = enginePrefix.engine;
        effectivePrompt = enginePrefix.prompt;
      }
    }

    let cleanedPrompt = router.stripResumeLines(effectivePrompt);
    if (resumeCommand && !cleanedPrompt.trim()) {
      cleanedPrompt = "continue";
    }

    const route = router.route(cleanedPrompt, resume, engineOverride, effectiveDefaultEngine);
    const overrides = resolveEngineOverrides(prefs, route.runner.engine, threadId);

    const abortController = new AbortController();
    running.set(key, { abort: abortController });

    const progress = new ProgressRenderer();
    const attachments = event.attachments?.map((a) => ({ local: a.local })) || [];
    const builtPrompt = buildPrompt(route.prompt, attachments);

    const progressPost = await bot.postMessage(event.channel, "_Working..._", event.rootId ? { rootId: event.rootId } : undefined);

    let lastEdit = 0;
    const editIfNeeded = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastEdit < 2000) return;
      lastEdit = now;
      await bot.updateMessage(event.channel, progressPost.id, progress.renderProgress());
    };

    try {
      for await (const evt of route.runner.run(builtPrompt, route.resume, {
        signal: abortController.signal,
        overrides,
      })) {
        const changed = progress.noteEvent(evt);
        if (evt.type === "completed") {
          if (evt.resume) {
            const resumeLine = route.runner.formatResume(evt.resume);
            progress.setResumeLine(resumeLine);
            appendSession(channelDir, {
              date: new Date().toISOString(),
              engine: evt.engine,
              resumeLine,
              resumeToken: evt.resume,
              channelId: event.channel,
              threadId: event.rootId || null,
            });
          }
          await editIfNeeded(true);
          // Ensure the subprocess exits after completion to unblock the queue.
          abortController.abort();
          break;
        } else if (changed) {
          await editIfNeeded(false);
        }
      }
    } catch (err) {
      logWarn("Run error", err instanceof Error ? err.message : String(err));
      await bot.updateMessage(event.channel, progressPost.id, "_Error: run failed._");
    } finally {
      running.delete(key);
    }
  },
};

logInfo("Starting yummy", workingDir);

const bot = new MattermostBot(handler, {
  baseUrl: MM_URL,
  token: MM_TOKEN,
  workingDir,
  store,
  allowedUsers: ALLOWED_USERS,
});

bot.start();
