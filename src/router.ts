import type { EngineId, ResumeToken } from "./model.js";
import type { Runner } from "./runners/runner-base.js";

export type RouteChoice = {
  runner: Runner;
  resume: ResumeToken | null;
  prompt: string;
};

export class AutoRouter {
  private runners: Runner[];
  private defaultEngine: EngineId;

  constructor(runners: Runner[], defaultEngine: EngineId) {
    this.runners = runners;
    this.defaultEngine = defaultEngine;
  }

  resolveResume(text: string | null, replyText: string | null): ResumeToken | null {
    const sources = [text, replyText];
    for (const source of sources) {
      if (!source) continue;
      for (const runner of this.runners) {
        const token = runner.extractResume(source);
        if (token) return token;
      }
    }
    return null;
  }

  selectRunner(engine: EngineId): Runner {
    const found = this.runners.find((r) => r.engine === engine);
    if (!found) {
      throw new Error(`No runner for engine '${engine}'`);
    }
    return found;
  }

  stripResumeLines(text: string): string {
    let removed = false;
    const lines = text.split(/\r?\n/);
    const filtered = lines.filter((line) => {
      const isResume = this.runners.some((runner) => runner.isResumeLine(line));
      if (isResume) removed = true;
      return !isResume;
    });
    const prompt = filtered.join("\n").trim();
    if (!prompt && removed) return "continue";
    return prompt;
  }

  route(
    prompt: string,
    resume: ResumeToken | null,
    overrideEngine?: EngineId,
    fallbackEngine?: EngineId,
  ): RouteChoice {
    const engine = resume?.engine || overrideEngine || fallbackEngine || this.defaultEngine;
    const runner = this.selectRunner(engine);
    return { runner, resume, prompt };
  }
}
