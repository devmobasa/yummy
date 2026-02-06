import { homedir } from "os";
import { join, sep } from "path";
import { randomUUID } from "crypto";
import { JsonlSubprocessRunner, type RunOptions } from "./runner-base.js";
import type { Action, EngineId, ResumeToken, TakopiEvent } from "../model.js";
import { relativizeCommand, relativizePath } from "../utils/paths.js";

const ENGINE: EngineId = "pi";
const RESUME_RE = /^\s*`?pi\s+--session\s+(?<token>.+?)`?\s*$/gim;
const RESUME_LINE_RE = /^\s*`?pi\s+--session\s+.+?`?\s*$/i;
const SESSION_ID_PREFIX_LEN = 8;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

type PiEvent = {
  type: string;
  [key: string]: unknown;
};

type PiStreamState = {
  resume: ResumeToken;
  allowIdPromotion: boolean;
  pendingActions: Map<string, Action>;
  autoCompactionActionId?: string;
  autoCompactionReason?: string;
  autoRetryActionId?: string;
  lastAssistantText?: string;
  lastAssistantError?: string;
  lastUsage?: Record<string, unknown>;
  started: boolean;
  turnIndex: number;
  activeTurnId?: string;
  noteSeq: number;
};

function extractTextBlocks(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const type = (item as { type?: unknown }).type;
    if (type !== "text") continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text === "string" && text) {
      parts.push(text);
    }
  }
  if (parts.length === 0) return undefined;
  return parts.join("").trim() || undefined;
}

function assistantError(message: Record<string, unknown>): string | undefined {
  const stopReason = message.stopReason;
  if (stopReason === "error" || stopReason === "aborted") {
    const errorMessage = message.errorMessage;
    if (typeof errorMessage === "string" && errorMessage) {
      return errorMessage;
    }
    return `pi run ${stopReason}`;
  }
  return undefined;
}

function lastAssistantMessage(messages: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (item && typeof item === "object" && (item as { role?: unknown }).role === "assistant") {
      return item as Record<string, unknown>;
    }
  }
  return undefined;
}

function toolInputPath(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function toolKindAndTitle(name: string, args: Record<string, unknown>): { kind: string; title: string } {
  const tool = name.toLowerCase();
  if (tool === "bash" || tool === "shell" || tool === "killshell") {
    const command = args.command;
    return { kind: "command", title: relativizeCommand(String(command ?? "bash")) };
  }
  if (tool === "edit" || tool === "write" || tool === "notebookedit" || tool === "multiedit") {
    const path = toolInputPath(args, ["path"]);
    if (path) return { kind: "file_change", title: relativizePath(String(path)) };
    return { kind: "file_change", title: tool };
  }
  if (tool === "read") {
    const path = toolInputPath(args, ["path"]);
    if (path) return { kind: "tool", title: `read: \`${relativizePath(String(path))}\`` };
    return { kind: "tool", title: "read" };
  }
  if (tool === "glob") {
    const pattern = args.pattern;
    return { kind: "tool", title: pattern ? `glob: \`${pattern}\`` : "glob" };
  }
  if (tool === "grep") {
    const pattern = args.pattern;
    return { kind: "tool", title: pattern ? `grep: ${pattern}` : "grep" };
  }
  if (tool === "find") {
    const pattern = args.pattern;
    return { kind: "tool", title: pattern ? `find: ${pattern}` : "find" };
  }
  if (tool === "ls") {
    const path = toolInputPath(args, ["path"]);
    return { kind: "tool", title: path ? `ls: \`${relativizePath(String(path))}\`` : "ls" };
  }
  if (tool === "websearch" || tool === "web_search") {
    const query = args.query;
    return { kind: "web_search", title: String(query ?? "search") };
  }
  if (tool === "webfetch" || tool === "web_fetch") {
    const url = args.url;
    return { kind: "web_search", title: String(url ?? "fetch") };
  }
  if (tool === "todowrite" || tool === "todoread") {
    return { kind: "note", title: tool === "todowrite" ? "update todos" : "read todos" };
  }
  if (tool === "askuserquestion") {
    return { kind: "note", title: "ask user" };
  }
  if (tool === "task" || tool === "agent") {
    const desc = args.description ?? args.prompt;
    return { kind: "subagent", title: String(desc ?? name) };
  }
  return { kind: "tool", title: name };
}

function sanitizePrompt(prompt: string): string {
  if (prompt.startsWith("-")) return ` ${prompt}`;
  return prompt;
}

function normalizeThinkingLevel(value?: string): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "none") return "off";
  if (!THINKING_LEVELS.has(normalized)) return null;
  return normalized;
}

function nextNoteId(state: PiStreamState, prefix: string): string {
  state.noteSeq += 1;
  return `${prefix}_${state.noteSeq}`;
}

function defaultSessionDir(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const cwd = process.cwd();
  const safe = `--${cwd.replace(/[\\/]/g, "-").replace(/:/g, "-")}--`;
  return join(agentDir, "sessions", safe);
}

function newSessionPath(sessionDir?: string): string {
  const base = sessionDir || defaultSessionDir();
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const token = randomUUID().replace(/-/g, "");
  return join(base, `${timestamp}_${token}.jsonl`);
}

function looksLikeSessionPath(token: string): boolean {
  if (!token) return false;
  if (token.endsWith(".jsonl")) return true;
  if (token.includes("/") || token.includes("\\")) return true;
  return token.startsWith("~");
}

function shortSessionId(sessionId: string): string {
  if (sessionId.includes("-")) {
    return sessionId.split("-", 1)[0];
  }
  if (sessionId.length > SESSION_ID_PREFIX_LEN) {
    return sessionId.slice(0, SESSION_ID_PREFIX_LEN);
  }
  return sessionId;
}

function maybePromoteSessionId(state: PiStreamState, sessionId?: string): void {
  if (!sessionId) return;
  if (state.started) return;
  if (!state.allowIdPromotion) return;
  if (!looksLikeSessionPath(state.resume.value)) return;
  state.resume = { engine: ENGINE, value: shortSessionId(sessionId) };
  state.allowIdPromotion = false;
}

export class PiRunner extends JsonlSubprocessRunner<PiEvent, PiStreamState> {
  engine: EngineId = ENGINE;
  private piCmd: string;
  private extraArgs: string[];
  private model?: string;
  private provider?: string;
  private sessionDir?: string;
  private thinking?: string;
  private title: string;

  constructor(options: {
    cmd?: string;
    extraArgs?: string[];
    model?: string;
    provider?: string;
    sessionDir?: string;
    thinking?: string;
    title?: string;
  }) {
    super();
    this.piCmd = options.cmd || "pi";
    this.extraArgs = options.extraArgs || [];
    this.model = options.model;
    this.provider = options.provider;
    this.sessionDir = options.sessionDir;
    this.thinking = options.thinking;
    this.title = options.title || (options.model ? `pi:${options.model}` : "pi");
  }

  formatResume(token: ResumeToken): string {
    if (token.engine !== ENGINE) throw new Error(`resume token is for engine ${token.engine}`);
    const value = token.value;
    const needsQuotes = value.includes(" ") || value.includes("\t");
    const escaped = value.replace(/"/g, "\\\"");
    const payload = needsQuotes ? `"${escaped}"` : escaped;
    return `\`pi --session ${payload}\``;
  }

  extractResume(text: string | null): ResumeToken | null {
    if (!text) return null;
    let found: string | undefined;
    for (const match of text.matchAll(RESUME_RE)) {
      const token = match.groups?.token;
      if (!token) continue;
      let trimmed = token.trim();
      if (trimmed.length >= 2 && (trimmed.startsWith("\"") || trimmed.startsWith("'"))) {
        const quote = trimmed[0];
        if (trimmed.endsWith(quote)) trimmed = trimmed.slice(1, -1);
      }
      found = trimmed;
    }
    if (!found) return null;
    return { engine: ENGINE, value: found };
  }

  isResumeLine(line: string): boolean {
    return RESUME_LINE_RE.test(line);
  }

  protected command(): string {
    return this.piCmd;
  }

  protected buildArgs(
    prompt: string,
    _resume: ResumeToken | null,
    state: PiStreamState,
    options?: RunOptions,
  ): string[] {
    const overrides = options?.overrides;
    const args = [...this.extraArgs, "--print", "--mode", "json"];
    if (this.provider) args.push("--provider", this.provider);
    const model = overrides?.model ?? this.model;
    if (model) args.push("--model", model);
    const thinking = normalizeThinkingLevel(overrides?.reasoning ?? this.thinking);
    if (thinking) args.push("--thinking", thinking);
    if (this.sessionDir) args.push("--session-dir", this.sessionDir);
    args.push("--session", state.resume.value);
    args.push(sanitizePrompt(prompt));
    return args;
  }

  protected newState(_prompt: string, resume: ResumeToken | null, _options?: RunOptions): PiStreamState {
    const token = resume ?? { engine: ENGINE, value: newSessionPath(this.sessionDir) };
    return {
      resume: token,
      allowIdPromotion: resume == null && looksLikeSessionPath(token.value),
      pendingActions: new Map(),
      started: false,
      turnIndex: 0,
      noteSeq: 0,
    };
  }

  protected env(_state: PiStreamState): NodeJS.ProcessEnv {
    return { ...process.env, NO_COLOR: "1", CI: "1" };
  }

  protected stdinPayload(prompt: string, _resume: ResumeToken | null, _state: PiStreamState, _options?: RunOptions): string | null {
    // pi expects prompt as an argument, not stdin
    return null;
  }

  protected decodeLine(line: string): PiEvent | null {
    try {
      const data = JSON.parse(line) as PiEvent;
      if (!data || typeof data !== "object" || typeof data.type !== "string") return null;
      return data;
    } catch {
      return null;
    }
  }

  protected translate(
    data: PiEvent,
    state: PiStreamState,
    _resume: ResumeToken | null,
    _foundSession: ResumeToken | null,
  ): TakopiEvent[] {
    const out: TakopiEvent[] = [];
    if (data.type === "session") {
      const sessionId = typeof data.id === "string" ? data.id : undefined;
      maybePromoteSessionId(state, sessionId);
      if (!state.started) {
        out.push({ type: "started", engine: ENGINE, resume: state.resume, title: this.title });
        state.started = true;
      }
      return out;
    }

    if (!state.started) {
      out.push({ type: "started", engine: ENGINE, resume: state.resume, title: this.title });
      state.started = true;
    }

    switch (data.type) {
      case "turn_start": {
        const actionId = `turn_${state.turnIndex}`;
        state.turnIndex += 1;
        state.activeTurnId = actionId;
        out.push({
          type: "action",
          engine: ENGINE,
          action: { id: actionId, kind: "turn", title: "turn started" },
          phase: "started",
        });
        break;
      }
      case "tool_execution_start": {
        const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
        const toolName = typeof data.toolName === "string" ? data.toolName : "tool";
        const args = (data.args && typeof data.args === "object" ? data.args : {}) as Record<string, unknown>;
        if (toolCallId) {
          const { kind, title } = toolKindAndTitle(toolName, args);
          const detail: Record<string, unknown> = { tool_name: toolName, args };
          if (kind === "file_change" && args.path) {
            detail.changes = [{ path: String(args.path), kind: "update" }];
          }
          const action: Action = { id: toolCallId, kind, title, detail };
          state.pendingActions.set(action.id, action);
          out.push({ type: "action", engine: ENGINE, action, phase: "started" });
        }
        break;
      }
      case "tool_execution_update": {
        const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
        const toolName = typeof data.toolName === "string" ? data.toolName : "tool";
        const args = (data.args && typeof data.args === "object" ? data.args : {}) as Record<string, unknown>;
        if (toolCallId) {
          const pending = state.pendingActions.get(toolCallId);
          const { kind, title } = pending ?? toolKindAndTitle(toolName, args);
          const detail = { ...(pending?.detail || {}), partial_result: data.partialResult };
          const action: Action = { id: toolCallId, kind, title, detail };
          state.pendingActions.set(toolCallId, action);
          out.push({ type: "action", engine: ENGINE, action, phase: "updated" });
        }
        break;
      }
      case "tool_execution_end": {
        const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
        const toolName = typeof data.toolName === "string" ? data.toolName : "tool";
        const isError = Boolean(data.isError);
        if (toolCallId) {
          const pending = state.pendingActions.get(toolCallId);
          const action = pending || { id: toolCallId, kind: "tool", title: toolName };
          state.pendingActions.delete(toolCallId);
          const detail = { ...(action.detail || {}), result: data.result, is_error: isError };
          out.push({
            type: "action",
            engine: ENGINE,
            action: { ...action, detail },
            phase: "completed",
            ok: !isError,
          });
        }
        break;
      }
      case "turn_end": {
        const actionId = state.activeTurnId ?? `turn_${state.turnIndex}`;
        if (!state.activeTurnId) {
          state.turnIndex += 1;
        }
        state.activeTurnId = undefined;
        const toolResults = Array.isArray(data.toolResults) ? data.toolResults.length : 0;
        out.push({
          type: "action",
          engine: ENGINE,
          action: { id: actionId, kind: "turn", title: "turn completed", detail: { tool_results: toolResults } },
          phase: "completed",
          ok: true,
        });
        break;
      }
      case "message_update": {
        if (data.message && typeof data.message === "object") {
          const message = data.message as Record<string, unknown>;
          if (message.role === "assistant") {
            const text = extractTextBlocks(message.content);
            if (text) state.lastAssistantText = text;
          }
        }
        break;
      }
      case "message_end": {
        if (data.message && typeof data.message === "object") {
          const message = data.message as Record<string, unknown>;
          if (message.role === "assistant") {
            const text = extractTextBlocks(message.content);
            if (text) state.lastAssistantText = text;
            if (message.usage && typeof message.usage === "object") {
              state.lastUsage = message.usage as Record<string, unknown>;
            }
            const error = assistantError(message);
            if (error) state.lastAssistantError = error;
          }
        }
        break;
      }
      case "auto_compaction_start": {
        const reason = typeof data.reason === "string" ? data.reason : undefined;
        const title = reason === "overflow" ? "auto-compaction (overflow)" : "auto-compaction";
        const actionId = state.autoCompactionActionId ?? nextNoteId(state, "auto_compaction");
        state.autoCompactionActionId = actionId;
        state.autoCompactionReason = reason;
        out.push({
          type: "action",
          engine: ENGINE,
          action: { id: actionId, kind: "note", title, detail: { reason } },
          phase: "started",
        });
        break;
      }
      case "auto_compaction_end": {
        const actionId = state.autoCompactionActionId ?? nextNoteId(state, "auto_compaction");
        const reason = state.autoCompactionReason;
        const title = reason === "overflow" ? "auto-compaction (overflow)" : "auto-compaction";
        const aborted = data.aborted === true;
        const errorMessage = typeof data.errorMessage === "string" ? data.errorMessage : undefined;
        const ok = !aborted && !errorMessage;
        const detail: Record<string, unknown> = {
          reason,
          aborted,
          will_retry: data.willRetry === true,
        };
        if (data.result && typeof data.result === "object") {
          detail.result = data.result;
        }
        if (errorMessage) {
          detail.error_message = errorMessage;
        }
        out.push({
          type: "action",
          engine: ENGINE,
          action: { id: actionId, kind: "note", title, detail },
          phase: "completed",
          ok,
        });
        state.autoCompactionActionId = undefined;
        state.autoCompactionReason = undefined;
        break;
      }
      case "auto_retry_start": {
        const attempt = typeof data.attempt === "number" ? data.attempt : undefined;
        const maxAttempts = typeof data.maxAttempts === "number" ? data.maxAttempts : undefined;
        const delayMs = typeof data.delayMs === "number" ? data.delayMs : undefined;
        const errorMessage = typeof data.errorMessage === "string" ? data.errorMessage : undefined;
        const actionId = state.autoRetryActionId ?? nextNoteId(state, "auto_retry");
        const phase = state.autoRetryActionId ? "updated" : "started";
        state.autoRetryActionId = actionId;
        const delaySeconds = delayMs != null ? Math.round(delayMs / 1000) : undefined;
        const title =
          attempt != null && maxAttempts != null && delaySeconds != null
            ? `retrying (${attempt}/${maxAttempts}) in ${delaySeconds}s`
            : attempt != null && maxAttempts != null
              ? `retrying (${attempt}/${maxAttempts})`
              : "retrying";
        out.push({
          type: "action",
          engine: ENGINE,
          action: {
            id: actionId,
            kind: "note",
            title,
            detail: {
              attempt,
              max_attempts: maxAttempts,
              delay_ms: delayMs,
              error_message: errorMessage,
            },
          },
          phase,
        });
        break;
      }
      case "auto_retry_end": {
        const actionId = state.autoRetryActionId ?? nextNoteId(state, "auto_retry");
        const attempt = typeof data.attempt === "number" ? data.attempt : undefined;
        const success = data.success === true;
        const finalError = typeof data.finalError === "string" ? data.finalError : undefined;
        const title = success
          ? attempt != null
            ? `retry succeeded (attempt ${attempt})`
            : "retry succeeded"
          : attempt != null
            ? `retry failed after ${attempt} attempts`
            : "retry failed";
        out.push({
          type: "action",
          engine: ENGINE,
          action: {
            id: actionId,
            kind: "note",
            title,
            detail: { success, attempt, final_error: finalError },
          },
          phase: "completed",
          ok: success,
        });
        state.autoRetryActionId = undefined;
        break;
      }
      case "agent_end": {
        if (Array.isArray(data.messages)) {
          const assistant = lastAssistantMessage(data.messages);
          if (assistant) {
            const text = extractTextBlocks(assistant.content);
            if (text) state.lastAssistantText = text;
            if (assistant.usage && typeof assistant.usage === "object") {
              state.lastUsage = assistant.usage as Record<string, unknown>;
            }
            const error = assistantError(assistant);
            if (error) state.lastAssistantError = error;
          }
        }
        out.push({
          type: "completed",
          engine: ENGINE,
          ok: state.lastAssistantError == null,
          answer: state.lastAssistantText || "",
          resume: state.resume,
          error: state.lastAssistantError,
          usage: state.lastUsage,
        });
        break;
      }
      default:
        break;
    }

    return out;
  }

  protected processErrorEvents(
    rc: number,
    _resume: ResumeToken | null,
    _foundSession: ResumeToken | null,
    state: PiStreamState,
    stderrTail: string,
  ): TakopiEvent[] {
    const message = rc === -1 ? "pi cancelled" : `pi failed (rc=${rc}).`;
    const detail = stderrTail ? `${message}\n${stderrTail}` : message;
    return [
      { type: "action", engine: ENGINE, action: { id: "pi.error", kind: "note", title: message, detail: { stderr: stderrTail } }, phase: "completed", ok: false },
      {
        type: "completed",
        engine: ENGINE,
        ok: false,
        answer: state.lastAssistantText || "",
        resume: state.resume,
        error: detail,
        usage: state.lastUsage,
      },
    ];
  }

  protected streamEndEvents(
    _resume: ResumeToken | null,
    _foundSession: ResumeToken | null,
    state: PiStreamState,
  ): TakopiEvent[] {
    return [
      {
        type: "completed",
        engine: ENGINE,
        ok: false,
        answer: state.lastAssistantText || "",
        resume: state.resume,
        error: "pi finished without an agent_end event",
        usage: state.lastUsage,
      },
    ];
  }
}

export function createPiRunnerFromEnv(): PiRunner {
  const extraArgs = (process.env.YUMMY_PI_EXTRA_ARGS || "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return new PiRunner({
    cmd: process.env.YUMMY_PI_CMD || "pi",
    extraArgs,
    model: process.env.YUMMY_PI_MODEL,
    provider: process.env.YUMMY_PI_PROVIDER,
    sessionDir: process.env.YUMMY_PI_SESSION_DIR,
    thinking: process.env.YUMMY_PI_THINKING,
    title: process.env.YUMMY_PI_TITLE,
  });
}
