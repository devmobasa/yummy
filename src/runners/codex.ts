import { JsonlSubprocessRunner, type RunOptions } from "./runner-base.js";
import type { Action, EngineId, ResumeToken, TakopiEvent } from "../model.js";
import { relativizeCommand, relativizePath } from "../utils/paths.js";

const ENGINE: EngineId = "codex";
const RESUME_RE = /^\s*`?codex\s+resume\s+(?<token>[^`\s]+)`?\s*$/gim;
const RESUME_LINE_RE = /^\s*`?codex\s+resume\s+[^`\s]+`?\s*$/i;
const RECONNECT_RE = /^Reconnecting\.\.\.\s*(?<attempt>\d+)\/(?<max>\d+)\s*$/i;
const REASONING_LEVELS = new Set(["none", "off", "minimal", "low", "medium", "high", "xhigh"]);
const DEFAULT_CODEX_ARGS = ["-c", "notify=[]"];

type CodexEvent = {
  type: string;
  [key: string]: unknown;
};

type CodexRunState = {
  finalAnswer?: string;
  turnIndex: number;
};

function parseReconnect(message: string): { attempt: number; max: number } | null {
  const match = message.match(RECONNECT_RE);
  if (!match?.groups) return null;
  const attempt = Number(match.groups.attempt);
  const max = Number(match.groups.max);
  if (Number.isNaN(attempt) || Number.isNaN(max)) return null;
  return { attempt, max };
}

function normalizeReasoningLevel(value?: string): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (!REASONING_LEVELS.has(normalized)) return null;
  if (normalized === "off") return "none";
  return normalized;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function hasFlagPrefix(args: string[], prefix: string): boolean {
  return args.some((arg) => arg.startsWith(prefix));
}

function shortToolName(server?: string, tool?: string): string {
  return [server, tool].filter(Boolean).join(".") || "tool";
}

function summarizeToolResult(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const summary: Record<string, unknown> = {};
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) summary.content_blocks = content.length;
  else if (content != null) summary.content_blocks = 1;
  if ("structured_content" in result) {
    summary.has_structured = (result as { structured_content?: unknown }).structured_content != null;
  } else if ("structured" in result) {
    summary.has_structured = (result as { structured?: unknown }).structured != null;
  }
  return Object.keys(summary).length ? summary : null;
}

function formatChangeSummary(changes: unknown[]): string {
  const paths: string[] = [];
  for (const change of changes) {
    if (!change || typeof change !== "object") continue;
    const path = (change as { path?: unknown }).path;
    if (typeof path === "string" && path) paths.push(path);
  }
  if (!paths.length) return `${changes.length || 0} files`;
  return paths.join(", ");
}

function summarizeTodo(items: unknown): { done: number; total: number; nextText?: string } {
  if (!Array.isArray(items)) return { done: 0, total: 0 };
  let done = 0;
  let total = 0;
  let nextText: string | undefined;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    total += 1;
    const completed = (raw as { completed?: unknown }).completed === true;
    if (completed) {
      done += 1;
      continue;
    }
    if (!nextText) {
      const text = (raw as { text?: unknown }).text;
      if (typeof text === "string" && text) nextText = text;
    }
  }
  return { done, total, nextText };
}

function todoTitle(summary: { done: number; total: number; nextText?: string }): string {
  if (summary.total <= 0) return "todo";
  if (summary.nextText) return `todo ${summary.done}/${summary.total}: ${summary.nextText}`;
  return `todo ${summary.done}/${summary.total}: done`;
}

function translateItem(phase: "started" | "updated" | "completed", item: Record<string, unknown>): TakopiEvent[] {
  const itemType = item.type;
  const id = typeof item.id === "string" ? item.id : undefined;
  if (!id || typeof itemType !== "string") return [];

  switch (itemType) {
    case "command_execution": {
      const command = String(item.command || "");
      const title = relativizeCommand(command);
      if (phase !== "completed") {
        return [{ type: "action", engine: ENGINE, action: { id, kind: "command", title }, phase }];
      }
      const status = String(item.status || "");
      const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
      const ok = status === "completed" && (exitCode == null || exitCode === 0);
      return [
        {
          type: "action",
          engine: ENGINE,
          action: { id, kind: "command", title, detail: { exit_code: exitCode, status } },
          phase: "completed",
          ok,
        },
      ];
    }
    case "mcp_tool_call": {
      const title = shortToolName(item.server as string | undefined, item.tool as string | undefined);
      const detail: Record<string, unknown> = {
        server: item.server,
        tool: item.tool,
        status: item.status,
        arguments: item.arguments,
      };
      if (phase !== "completed") {
        return [{ type: "action", engine: ENGINE, action: { id, kind: "tool", title, detail }, phase }];
      }
      const ok = item.status === "completed" && item.error == null;
      const resultSummary = summarizeToolResult(item.result);
      if (resultSummary) detail.result_summary = resultSummary;
      if (item.error) detail.error_message = (item.error as { message?: unknown }).message;
      return [
        {
          type: "action",
          engine: ENGINE,
          action: { id, kind: "tool", title, detail },
          phase: "completed",
          ok,
        },
      ];
    }
    case "web_search": {
      const query = String(item.query || "");
      const detail = { query };
      if (phase !== "completed") {
        return [{ type: "action", engine: ENGINE, action: { id, kind: "web_search", title: query, detail }, phase }];
      }
      return [{ type: "action", engine: ENGINE, action: { id, kind: "web_search", title: query, detail }, phase: "completed", ok: true }];
    }
    case "file_change": {
      if (phase !== "completed") return [];
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const title = formatChangeSummary(changes as unknown[]);
      const status = String(item.status || "");
      const ok = status === "completed";
      return [
        {
          type: "action",
          engine: ENGINE,
          action: { id, kind: "file_change", title, detail: { changes, status } },
          phase: "completed",
          ok,
        },
      ];
    }
    case "todo_list": {
      const summary = summarizeTodo(item.items);
      const title = todoTitle(summary);
      const detail = { done: summary.done, total: summary.total };
      if (phase !== "completed") {
        return [{ type: "action", engine: ENGINE, action: { id, kind: "note", title, detail }, phase }];
      }
      return [{ type: "action", engine: ENGINE, action: { id, kind: "note", title, detail }, phase: "completed", ok: true }];
    }
    case "reasoning": {
      const text = String(item.text || "");
      if (phase !== "completed") {
        return [{ type: "action", engine: ENGINE, action: { id, kind: "note", title: text }, phase }];
      }
      return [{ type: "action", engine: ENGINE, action: { id, kind: "note", title: text }, phase: "completed", ok: true }];
    }
    case "error": {
      if (phase !== "completed") return [];
      const message = String(item.message || "error");
      return [
        {
          type: "action",
          engine: ENGINE,
          action: { id, kind: "warning", title: message, detail: { message } },
          phase: "completed",
          ok: false,
          message,
          level: "warning",
        },
      ];
    }
    default:
      return [];
  }
}

export class CodexRunner extends JsonlSubprocessRunner<CodexEvent, CodexRunState> {
  engine: EngineId = ENGINE;
  private codexCmd: string;
  private extraArgs: string[];
  private title: string;
  private model?: string;
  private reasoning?: string;

  constructor(options: { cmd?: string; extraArgs?: string[]; title?: string; model?: string; reasoning?: string }) {
    super();
    this.codexCmd = options.cmd || "codex";
    this.extraArgs = options.extraArgs || [];
    this.title = options.title || "Codex";
    this.model = options.model;
    this.reasoning = options.reasoning;
  }

  formatResume(token: ResumeToken): string {
    if (token.engine !== ENGINE) throw new Error(`resume token is for engine ${token.engine}`);
    return `\`codex resume ${token.value}\``;
  }

  extractResume(text: string | null): ResumeToken | null {
    if (!text) return null;
    let found: string | undefined;
    for (const match of text.matchAll(RESUME_RE)) {
      const token = match.groups?.token;
      if (!token) continue;
      found = token.trim();
    }
    if (!found) return null;
    return { engine: ENGINE, value: found };
  }

  isResumeLine(line: string): boolean {
    return RESUME_LINE_RE.test(line);
  }

  protected command(): string {
    return this.codexCmd;
  }

  protected buildArgs(
    _prompt: string,
    resume: ResumeToken | null,
    _state: CodexRunState,
    options?: RunOptions,
  ): string[] {
    const overrides = options?.overrides;
    const args = [...this.extraArgs];
    const model = overrides?.model ?? this.model;
    const reasoning = normalizeReasoningLevel(overrides?.reasoning ?? this.reasoning);
    if (model) args.push("--model", model);
    if (reasoning) args.push("-c", `model_reasoning_effort=${reasoning}`);
    args.push("exec", "--json");
    if (!hasFlag(args, "--skip-git-repo-check")) args.push("--skip-git-repo-check");
    if (!hasFlagPrefix(args, "--color")) args.push("--color=never");
    if (resume) {
      args.push("resume", resume.value, "-");
    } else {
      args.push("-");
    }
    return args;
  }

  protected newState(_prompt: string, _resume: ResumeToken | null, _options?: RunOptions): CodexRunState {
    return { turnIndex: 0 };
  }

  protected stdinPayload(_prompt: string, _resume: ResumeToken | null, _state: CodexRunState, _options?: RunOptions): string {
    return `${_prompt}\n`;
  }

  protected decodeLine(line: string): CodexEvent | null {
    try {
      const data = JSON.parse(line) as CodexEvent;
      if (!data || typeof data !== "object" || typeof data.type !== "string") return null;
      return data;
    } catch {
      return null;
    }
  }

  protected translate(
    data: CodexEvent,
    state: CodexRunState,
    resume: ResumeToken | null,
    foundSession: ResumeToken | null,
  ): TakopiEvent[] {
    const type = data.type;
    switch (type) {
      case "thread.started": {
        const threadId = String(data.thread_id || "");
        if (!threadId) return [];
        return [{ type: "started", engine: ENGINE, resume: { engine: ENGINE, value: threadId }, title: this.title }];
      }
      case "item.started":
      case "item.updated":
      case "item.completed": {
        const phase = type === "item.started" ? "started" : type === "item.updated" ? "updated" : "completed";
        if (data.item && typeof data.item === "object") {
          const item = data.item as Record<string, unknown>;
          if (phase === "completed" && item.type === "agent_message") {
            const text = typeof item.text === "string" ? item.text : "";
            if (text) state.finalAnswer = text;
            return [];
          }
          return translateItem(phase, item);
        }
        return [];
      }
      case "turn.failed": {
        const errorMsg = (data.error as { message?: unknown } | undefined)?.message;
        const message = typeof errorMsg === "string" ? errorMsg : "codex turn failed";
        const resumeToken = foundSession ?? resume ?? undefined;
        return [
          {
            type: "completed",
            engine: ENGINE,
            ok: false,
            answer: state.finalAnswer || "",
            resume: resumeToken,
            error: message,
          },
        ];
      }
      case "turn.completed": {
        const usage = data.usage && typeof data.usage === "object" ? (data.usage as Record<string, unknown>) : undefined;
        const resumeToken = foundSession ?? resume ?? undefined;
        return [
          {
            type: "completed",
            engine: ENGINE,
            ok: true,
            answer: state.finalAnswer || "",
            resume: resumeToken,
            usage,
          },
        ];
      }
      case "turn.started": {
        const actionId = `turn_${state.turnIndex}`;
        state.turnIndex += 1;
        return [
          {
            type: "action",
            engine: ENGINE,
            action: { id: actionId, kind: "turn", title: "turn started" },
            phase: "started",
          },
        ];
      }
      case "error": {
        const message = typeof data.message === "string" ? data.message : "codex error";
        const reconnect = parseReconnect(message);
        if (reconnect) {
          const phase = reconnect.attempt <= 1 ? "started" : "updated";
          return [
            {
              type: "action",
              engine: ENGINE,
              action: {
                id: "codex.reconnect",
                kind: "note",
                title: message,
                detail: { attempt: reconnect.attempt, max: reconnect.max },
              },
              phase,
              level: "info",
            },
          ];
        }
        return [
          {
            type: "action",
            engine: ENGINE,
            action: { id: `note_${Date.now()}`, kind: "note", title: message },
            phase: "completed",
            ok: false,
            level: "warning",
          },
        ];
      }
      default:
        break;
    }

    return [];
  }

  protected processErrorEvents(
    rc: number,
    resume: ResumeToken | null,
    foundSession: ResumeToken | null,
    _state: CodexRunState,
    stderrTail: string,
  ): TakopiEvent[] {
    const message = rc === -1 ? "codex cancelled" : `codex exec failed (rc=${rc}).`;
    const detail = stderrTail ? `${message}\n${stderrTail}` : message;
    const resumeToken = foundSession ?? resume ?? undefined;
    return [
      {
        type: "action",
        engine: ENGINE,
        action: { id: "codex.error", kind: "warning", title: message, detail: { stderr: stderrTail } },
        phase: "completed",
        ok: false,
        level: "warning",
      },
      {
        type: "completed",
        engine: ENGINE,
        ok: false,
        answer: "",
        resume: resumeToken,
        error: detail,
      },
    ];
  }

  protected streamEndEvents(
    resume: ResumeToken | null,
    foundSession: ResumeToken | null,
    _state: CodexRunState,
  ): TakopiEvent[] {
    const resumeToken = foundSession ?? resume ?? undefined;
    return [
      {
        type: "completed",
        engine: ENGINE,
        ok: false,
        answer: "",
        resume: resumeToken,
        error: "codex finished without a completion event",
      },
    ];
  }
}

export function createCodexRunnerFromEnv(): CodexRunner {
  const rawExtra = process.env.YUMMY_CODEX_EXTRA_ARGS;
  const parsedExtra = (rawExtra || "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const extraArgs = rawExtra === undefined ? DEFAULT_CODEX_ARGS : parsedExtra;
  return new CodexRunner({
    cmd: process.env.YUMMY_CODEX_CMD || "codex",
    extraArgs,
    title: process.env.YUMMY_CODEX_TITLE || "Codex",
    model: process.env.YUMMY_CODEX_MODEL,
    reasoning: process.env.YUMMY_CODEX_REASONING,
  });
}
