import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import type { ResumeToken } from "./model.js";

export type SessionEntry = {
  date: string;
  engine: string;
  resumeLine: string;
  resumeToken: ResumeToken;
  channelId: string;
  threadId?: string | null;
};

export function appendSession(channelDir: string, entry: SessionEntry): void {
  if (!existsSync(channelDir)) {
    mkdirSync(channelDir, { recursive: true });
  }
  const path = join(channelDir, "sessions.jsonl");
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

export function listSessions(channelDir: string, limit = 20): SessionEntry[] {
  const path = join(channelDir, "sessions.jsonl");
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf-8").trim().split("\n").filter(Boolean);
  const entries: SessionEntry[] = [];
  for (const line of lines.slice(-limit)) {
    try {
      const parsed = JSON.parse(line) as SessionEntry;
      if (parsed && parsed.resumeLine) entries.push(parsed);
    } catch {
      // ignore
    }
  }
  return entries;
}
