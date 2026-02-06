import type { Runner } from "./runner-base.js";
import { createCodexRunnerFromEnv } from "./codex.js";
import { createPiRunnerFromEnv } from "./pi.js";

export function createRunners(): Runner[] {
  return [createPiRunnerFromEnv(), createCodexRunnerFromEnv()];
}
