import { existsSync, mkdirSync, readFileSync } from "fs";
import { appendFile, writeFile } from "fs/promises";
import { join } from "path";
import { logWarn } from "./log.js";

export interface Attachment {
  original: string;
  local: string;
}

export interface LoggedMessage {
  date: string;
  ts: string;
  user: string;
  userName?: string;
  displayName?: string;
  text: string;
  attachments: Attachment[];
  isBot: boolean;
}

export interface ChannelStoreConfig {
  workingDir: string;
  baseUrl: string;
  token: string;
}

interface PendingDownload {
  channelId: string;
  localPath: string;
  fileId: string;
}

interface FileInfo {
  id: string;
  name: string;
}

export class ChannelStore {
  private workingDir: string;
  private baseUrl: string;
  private token: string;
  private pendingDownloads: PendingDownload[] = [];
  private isDownloading = false;
  private recentlyLogged = new Map<string, number>();

  constructor(config: ChannelStoreConfig) {
    this.workingDir = config.workingDir;
    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.token = config.token;

    if (!existsSync(this.workingDir)) {
      mkdirSync(this.workingDir, { recursive: true });
    }
  }

  getChannelDir(channelId: string): string {
    const dir = join(this.workingDir, channelId);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  generateLocalFilename(originalName: string, timestamp: string): string {
    const ts = Number.parseInt(timestamp, 10);
    const safeTs = Number.isFinite(ts) ? ts : Date.now();
    const sanitized = originalName.replace(/[^a-zA-Z0-9._-]/g, "_");
    return `${safeTs}_${sanitized}`;
  }

  async processAttachments(channelId: string, fileIds: string[], timestamp: string): Promise<Attachment[]> {
    const attachments: Attachment[] = [];

    for (const fileId of fileIds) {
      let info: FileInfo | null = null;
      try {
        info = await this.getJson<FileInfo>(`/files/${fileId}/info`);
      } catch (error) {
        logWarn("Attachment info fetch failed", error instanceof Error ? error.message : String(error));
      }

      const name = info?.name || fileId;
      const filename = this.generateLocalFilename(name, timestamp);
      const localPath = `${channelId}/attachments/${filename}`;

      attachments.push({ original: name, local: localPath });
      this.pendingDownloads.push({ channelId, localPath, fileId });
    }

    void this.processDownloadQueue();
    return attachments;
  }

  async logMessage(channelId: string, message: LoggedMessage): Promise<boolean> {
    const dedupeKey = `${channelId}:${message.ts}`;
    if (this.recentlyLogged.has(dedupeKey)) {
      return false;
    }

    this.recentlyLogged.set(dedupeKey, Date.now());
    setTimeout(() => this.recentlyLogged.delete(dedupeKey), 60000);

    const logPath = join(this.getChannelDir(channelId), "log.jsonl");

    if (!message.date) {
      const date = new Date(Number.parseInt(message.ts, 10) || Date.now());
      message.date = date.toISOString();
    }

    const line = `${JSON.stringify(message)}\n`;
    await appendFile(logPath, line, "utf-8");
    return true;
  }

  async logBotResponse(channelId: string, text: string, ts: string): Promise<void> {
    await this.logMessage(channelId, {
      date: new Date().toISOString(),
      ts,
      user: "bot",
      text,
      attachments: [],
      isBot: true,
    });
  }

  getLastTimestamp(channelId: string): string | null {
    const logPath = join(this.workingDir, channelId, "log.jsonl");
    if (!existsSync(logPath)) return null;

    try {
      const content = readFileSync(logPath, "utf-8");
      const lines = content.trim().split("\n");
      if (!lines.length || lines[0] === "") return null;
      const lastLine = lines[lines.length - 1];
      const message = JSON.parse(lastLine) as LoggedMessage;
      return message.ts;
    } catch {
      return null;
    }
  }

  private async processDownloadQueue(): Promise<void> {
    if (this.isDownloading || this.pendingDownloads.length === 0) return;
    this.isDownloading = true;

    while (this.pendingDownloads.length > 0) {
      const item = this.pendingDownloads.shift();
      if (!item) break;
      try {
        await this.downloadAttachment(item.localPath, item.fileId);
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        logWarn("Failed to download attachment", `${item.localPath}: ${errorMsg}`);
      }
    }

    this.isDownloading = false;
  }

  private async downloadAttachment(localPath: string, fileId: string): Promise<void> {
    const filePath = join(this.workingDir, localPath);
    const dir = join(this.workingDir, localPath.substring(0, localPath.lastIndexOf("/")));
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    const response = await fetch(this.buildApiUrl(`/files/${fileId}`), {
      headers: { Authorization: `Bearer ${this.token}` },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const buffer = await response.arrayBuffer();
    await writeFile(filePath, Buffer.from(buffer));
  }

  private buildApiUrl(path: string): string {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    return `${this.baseUrl}/api/v4${normalized}`;
  }

  private async getJson<T>(path: string): Promise<T> {
    const response = await fetch(this.buildApiUrl(path), {
      headers: { Authorization: `Bearer ${this.token}` },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    return (await response.json()) as T;
  }
}
