import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";
import type { OAuthCredentials, OAuthProvider } from "./types.js";

const DEFAULT_AGENT_DIR = join(homedir(), ".pi", "agent");
const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

export function getAgentDir(): string {
  return process.env[ENV_AGENT_DIR] || DEFAULT_AGENT_DIR;
}

export function getAuthPath(): string {
  return join(getAgentDir(), "auth.json");
}

export function saveOAuthCredentials(provider: OAuthProvider, credentials: OAuthCredentials): void {
  const path = getAuthPath();
  const dir = dirname(path);

  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  let auth: Record<string, { type: "oauth" } & OAuthCredentials> = {};
  if (existsSync(path)) {
    try {
      auth = JSON.parse(readFileSync(path, "utf-8")) as Record<string, { type: "oauth" } & OAuthCredentials>;
    } catch {
      auth = {};
    }
  }

  auth[provider] = { type: "oauth", ...credentials };
  writeFileSync(path, JSON.stringify(auth, null, 2), "utf-8");
  chmodSync(path, 0o600);
}
