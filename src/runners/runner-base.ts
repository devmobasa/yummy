import { spawn } from "child_process";
import { createInterface } from "readline";
import type { Readable } from "stream";
import type { EngineId, EngineOverrides, ResumeToken, TakopiEvent } from "../model.js";
import { logWarn } from "../log.js";

export interface Runner {
  engine: EngineId;
  run(prompt: string, resume: ResumeToken | null, options?: RunOptions): AsyncGenerator<TakopiEvent>;
  formatResume(token: ResumeToken): string;
  extractResume(text: string | null): ResumeToken | null;
  isResumeLine(line: string): boolean;
}

export interface RunOptions {
  signal?: AbortSignal;
  overrides?: EngineOverrides;
}

export abstract class JsonlSubprocessRunner<TEvent, TState> implements Runner {
  abstract engine: EngineId;

  abstract formatResume(token: ResumeToken): string;
  abstract extractResume(text: string | null): ResumeToken | null;
  abstract isResumeLine(line: string): boolean;

  protected abstract command(): string;
  protected abstract buildArgs(
    prompt: string,
    resume: ResumeToken | null,
    state: TState,
    options?: RunOptions,
  ): string[];
  protected abstract newState(prompt: string, resume: ResumeToken | null, options?: RunOptions): TState;
  protected abstract decodeLine(line: string): TEvent | null;
  protected abstract translate(
    data: TEvent,
    state: TState,
    resume: ResumeToken | null,
    foundSession: ResumeToken | null,
  ): TakopiEvent[];
  protected abstract processErrorEvents(
    rc: number,
    resume: ResumeToken | null,
    foundSession: ResumeToken | null,
    state: TState,
    stderrTail: string,
  ): TakopiEvent[];
  protected abstract streamEndEvents(
    resume: ResumeToken | null,
    foundSession: ResumeToken | null,
    state: TState,
  ): TakopiEvent[];

  protected env(_state: TState): NodeJS.ProcessEnv | undefined {
    return undefined;
  }

  protected stdinPayload(prompt: string, _resume: ResumeToken | null, _state: TState, _options?: RunOptions): string | null {
    return prompt;
  }

  async *run(prompt: string, resume: ResumeToken | null, options?: RunOptions): AsyncGenerator<TakopiEvent> {
    const state = this.newState(prompt, resume, options);
    const args = this.buildArgs(prompt, resume, state, options);
    const child = spawn(this.command(), args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env(state),
      detached: true,
    });

    let stderrTail = "";
    const stderrStream = child.stderr as Readable | null;
    if (stderrStream) {
      stderrStream.on("data", (chunk) => {
        stderrTail += chunk.toString();
        if (stderrTail.length > 20000) {
          stderrTail = stderrTail.slice(stderrTail.length - 20000);
        }
      });
    }

    const payload = this.stdinPayload(prompt, resume, state, options);
    if (payload && child.stdin) {
      child.stdin.write(payload);
    }
    if (child.stdin) child.stdin.end();

    const onAbort = () => {
      if (child.pid) {
        killProcessTree(child.pid);
      }
    };

    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    let foundSession: ResumeToken | null = null;
    let completed = false;

    const rl = createInterface({ input: child.stdout as Readable });
    try {
      for await (const line of rl) {
        if (options?.signal?.aborted) {
          break;
        }
        const trimmed = line.trim();
        if (!trimmed) continue;
        const decoded = this.decodeLine(trimmed);
        if (!decoded) continue;
        const events = this.translate(decoded, state, resume, foundSession);
        for (const event of events) {
          if (event.type === "started") {
            foundSession = event.resume;
          }
          if (event.type === "completed") {
            completed = true;
          }
          yield event;
        }
      }
    } catch (err) {
      logWarn("Runner stream error", err instanceof Error ? err.message : String(err));
    } finally {
      rl.close();
    }

    const rc = await new Promise<number>((resolve) => {
      child.on("close", (code) => resolve(code ?? 0));
    });

    if (options?.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }

    if (completed) {
      return;
    }

    if (options?.signal?.aborted) {
      const abortEvents = this.processErrorEvents(-1, resume, foundSession, state, stderrTail.trim());
      if (abortEvents.length > 0) {
        for (const event of abortEvents) {
          yield event;
        }
        return;
      }
    }

    if (rc !== 0) {
      const errorEvents = this.processErrorEvents(rc, resume, foundSession, state, stderrTail.trim());
      for (const event of errorEvents) {
        yield event;
      }
      return;
    }

    const tailEvents = this.streamEndEvents(resume, foundSession, state);
    for (const event of tailEvents) {
      yield event;
    }
  }
}

export function killProcessTree(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}
