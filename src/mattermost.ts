import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { basename, join } from "path";
import WebSocket from "ws";
import type { RawData } from "ws";
import { logInfo, logWarn } from "./log.js";
import type { Attachment, ChannelStore } from "./store.js";

export interface MattermostEvent {
  type: "mention" | "dm" | "channel";
  channel: string;
  ts: string;
  user: string;
  userName?: string | null;
  displayName?: string | null;
  text: string;
  fileIds?: string[];
  attachments?: Attachment[];
  postId: string;
  rootId?: string | null;
  replyText?: string | null;
  isDirect: boolean;
  isMention: boolean;
  replyToBot: boolean;
  botUserName?: string | null;
}

export interface MattermostUser {
  id: string;
  userName: string;
  displayName: string;
}

export interface MattermostChannel {
  id: string;
  name: string;
  type: "D" | "G" | "O" | "P";
}

export interface ChannelInfo {
  id: string;
  name: string;
}

export interface UserInfo {
  id: string;
  userName: string;
  displayName: string;
}

export interface MattermostContext {
  message: {
    text: string;
    rawText: string;
    user: string;
    userName?: string;
    channel: string;
    ts: string;
    attachments: Array<{ local: string }>;
  };
  channelName?: string;
  channels: ChannelInfo[];
  users: UserInfo[];
  respond: (text: string, shouldLog?: boolean) => Promise<{ id: string; createAt: number }>;
  editMessage: (id: string, text: string) => Promise<void>;
  deleteMessage: (id: string) => Promise<void>;
  uploadFile: (filePath: string, title?: string) => Promise<void>;
}

export interface BridgeHandler {
  isRunning(key: string): boolean;
  shouldHandle(event: MattermostEvent): boolean;
  handleEvent(event: MattermostEvent, bot: MattermostBot): Promise<void>;
  handleCancel(key: string, bot: MattermostBot): Promise<void>;
}

type MattermostPost = {
  id: string;
  user_id: string;
  channel_id: string;
  message: string;
  create_at: number;
  root_id?: string;
  type?: string;
  file_ids?: string[];
  props?: Record<string, unknown>;
};

type PostsResponse = {
  order: string[];
  posts: Record<string, MattermostPost>;
};

class ChannelQueue {
  private queue: Array<() => Promise<void>> = [];
  private processing = false;

  enqueue(work: () => Promise<void>): void {
    this.queue.push(work);
    this.processNext();
  }

  private async processNext(): Promise<void> {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;
    const work = this.queue.shift()!;
    try {
      await work();
    } catch (err) {
      logWarn("Queue error", err instanceof Error ? err.message : String(err));
    }
    this.processing = false;
    this.processNext();
  }
}

export class MattermostBot {
  private handler: BridgeHandler;
  private workingDir: string;
  private store: ChannelStore;
  private baseUrl: string;
  private wsUrl: string;
  private token: string;
  private allowedUsers: Set<string> | null;
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private botUserId: string | null = null;
  private botUserName: string | null = null;
  private startupMs: number | null = null;

  private users = new Map<string, MattermostUser>();
  private channels = new Map<string, MattermostChannel>();
  private queues = new Map<string, ChannelQueue>();

  constructor(
    handler: BridgeHandler,
    config: { baseUrl: string; token: string; workingDir: string; store: ChannelStore; allowedUsers?: Set<string> | null },
  ) {
    this.handler = handler;
    this.workingDir = config.workingDir;
    this.store = config.store;
    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.wsUrl = this.buildWebSocketUrl(this.baseUrl);
    this.token = config.token;
    this.allowedUsers = config.allowedUsers ?? null;
  }

  async start(): Promise<void> {
    const me = await this.getJson<{ id: string; username: string; first_name?: string; last_name?: string; nickname?: string }>(
      "/users/me",
    );
    this.botUserId = me.id;
    this.botUserName = me.username;
    this.users.set(me.id, { id: me.id, userName: me.username, displayName: this.buildDisplayName(me) });

    await this.backfillAllChannels();

    this.connectWebSocket();
    this.startupMs = Date.now();

    logInfo("Mattermost WebSocket connected");
  }

  getUser(userId: string): MattermostUser | undefined {
    return this.users.get(userId);
  }

  getChannel(channelId: string): MattermostChannel | undefined {
    return this.channels.get(channelId);
  }

  getAllUsers(): MattermostUser[] {
    return Array.from(this.users.values());
  }

  getAllChannels(): MattermostChannel[] {
    return Array.from(this.channels.values());
  }

  getQueue(key: string): ChannelQueue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new ChannelQueue();
      this.queues.set(key, queue);
    }
    return queue;
  }

  async postMessage(
    channel: string,
    text: string,
    options?: { rootId?: string; fileIds?: string[] },
  ): Promise<{ id: string; createAt: number }> {
    const payload: { channel_id: string; message: string; root_id?: string; file_ids?: string[] } = {
      channel_id: channel,
      message: text,
    };
    if (options?.rootId) payload.root_id = options.rootId;
    if (options?.fileIds && options.fileIds.length > 0) payload.file_ids = options.fileIds;

    const post = await this.postJson<MattermostPost>("/posts", payload);
    return { id: post.id, createAt: post.create_at };
  }

  async updateMessage(channel: string, id: string, text: string): Promise<void> {
    await this.putJson(`/posts/${id}`, { id, channel_id: channel, message: text });
  }

  async deleteMessage(_channel: string, id: string): Promise<void> {
    await this.deleteJson(`/posts/${id}`);
  }

  async postInThread(channel: string, rootId: string, text: string): Promise<string> {
    const post = await this.postMessage(channel, text, { rootId });
    return post.id;
  }

  async uploadFile(channel: string, filePath: string, title?: string): Promise<void> {
    const fileName = title || basename(filePath);
    const formData = new FormData();
    const data = readFileSync(filePath);
    formData.append("files", new Blob([data]), fileName);
    formData.append("channel_id", channel);

    const response = await fetch(this.buildApiUrl("/files"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      body: formData,
    });

    if (!response.ok) {
      throw new Error(`File upload failed: HTTP ${response.status} ${response.statusText}`);
    }

    const result = (await response.json()) as { file_ids?: string[] };
    const fileIds = result.file_ids || [];
    await this.postMessage(channel, fileName, { fileIds });
  }

  logToFile(channel: string, entry: object): void {
    const dir = join(this.workingDir, channel);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const logPath = join(dir, "log.jsonl");
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  }

  async getPost(id: string): Promise<MattermostPost | null> {
    try {
      return await this.getJson<MattermostPost>(`/posts/${id}`);
    } catch (err) {
      logWarn("Failed to fetch post", err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  private connectWebSocket(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }

    this.ws = new WebSocket(this.wsUrl, {
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    });

    this.ws.on("open", () => {
      this.reconnectAttempts = 0;
    });

    this.ws.on("message", (data: RawData) => {
      try {
        const payload = JSON.parse(data.toString());
        if (payload.event === "posted" && payload.data?.post) {
          const post = JSON.parse(payload.data.post) as MattermostPost;
          void this.handlePost(post);
        }
      } catch (err) {
        logWarn("Failed to parse WebSocket message", err instanceof Error ? err.message : String(err));
      }
    });

    this.ws.on("close", () => {
      logWarn("Mattermost WebSocket closed - reconnecting", this.wsUrl);
      this.scheduleReconnect();
    });

    this.ws.on("error", (err: Error) => {
      logWarn("Mattermost WebSocket error", err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    const attempt = Math.min(this.reconnectAttempts, 6);
    const delayMs = Math.min(1000 * 2 ** attempt, 30000);
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, delayMs);
  }

  private async handlePost(post: MattermostPost): Promise<void> {
    if (post.type?.startsWith("system_")) return;
    if (!post.user_id || !post.channel_id) return;
    if (this.botUserId && post.user_id === this.botUserId) return;
    if (!post.message && (!post.file_ids || post.file_ids.length === 0)) return;

    await this.ensureChannel(post.channel_id);
    await this.ensureUser(post.user_id);
    if (!this.isAllowedUser(post.user_id)) {
      return;
    }

    const channel = this.channels.get(post.channel_id);
    const isDirect = channel?.type === "D";
    const isMention = !isDirect && this.isBotMention(post.message || "");

    let replyText: string | null = null;
    let replyToBot = false;
    if (post.root_id) {
      const root = await this.getPost(post.root_id);
      if (root?.message) {
        replyText = root.message;
      }
      if (root?.user_id && root.user_id === this.botUserId) {
        replyToBot = true;
      }
    }

    const cleanedText = this.stripBotMentions(post.message || "").trim();
    const event: MattermostEvent = {
      type: isDirect ? "dm" : isMention ? "mention" : "channel",
      channel: post.channel_id,
      ts: post.create_at.toString(),
      user: post.user_id,
      userName: this.users.get(post.user_id)?.userName ?? null,
      displayName: this.users.get(post.user_id)?.displayName ?? null,
      text: cleanedText,
      fileIds: post.file_ids,
      postId: post.id,
      rootId: post.root_id || null,
      replyText,
      isDirect,
      isMention,
      replyToBot,
      botUserName: this.botUserName,
    };

    event.attachments = await this.logUserMessage(event);

    if (this.startupMs && post.create_at < this.startupMs) {
      logInfo(`[${post.channel_id}] Logged old message (pre-startup), not triggering: ${event.text.substring(0, 30)}`);
      return;
    }

    const queueKey = post.root_id || post.channel_id;
    const handlerKey = `${event.channel}:${queueKey}`;

    if (this.isCancelMessage(event.text)) {
      const canCancel = event.isDirect || event.isMention || event.replyToBot;
      if (canCancel) {
        await this.handler.handleCancel(handlerKey, this);
      }
      return;
    }

    if (!this.handler.shouldHandle(event)) {
      return;
    }

    if (this.handler.isRunning(handlerKey)) {
      await this.handler.handleEvent(event, this);
      return;
    }

    this.getQueue(handlerKey).enqueue(() => this.handler.handleEvent(event, this));
  }

  private isBotMention(text: string): boolean {
    if (!this.botUserName) return false;
    const pattern = new RegExp(`(^|\\s)@${escapeRegExp(this.botUserName)}(\\b|$)`, "i");
    return pattern.test(text);
  }

  private stripBotMentions(text: string): string {
    if (!this.botUserName) return text;
    const pattern = new RegExp(`@${escapeRegExp(this.botUserName)}\\b`, "gi");
    return text.replace(pattern, "").replace(/\s{2,}/g, " ");
  }

  private isCancelMessage(text: string): boolean {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length) return false;
    const first = lines[0].toLowerCase();
    return /^\/?cancel\b/.test(first);
  }

  private async logUserMessage(event: MattermostEvent): Promise<Attachment[]> {
    const user = this.users.get(event.user);
    const attachments = event.fileIds ? await this.store.processAttachments(event.channel, event.fileIds, event.ts) : [];

    this.logToFile(event.channel, {
      date: new Date(parseInt(event.ts, 10)).toISOString(),
      ts: event.ts,
      user: event.user,
      userName: user?.userName,
      displayName: user?.displayName,
      text: event.text,
      attachments,
      isBot: false,
    });

    return attachments;
  }

  private async ensureChannel(channelId: string): Promise<void> {
    if (this.channels.has(channelId)) return;
    const channel = await this.getJson<MattermostChannel>(`/channels/${channelId}`);
    this.channels.set(channelId, channel);
  }

  private async ensureUser(userId: string): Promise<void> {
    if (this.users.has(userId)) return;
    const user = await this.getJson<{ id: string; username: string; first_name?: string; last_name?: string; nickname?: string }>(
      `/users/${userId}`,
    );
    this.users.set(user.id, {
      id: user.id,
      userName: user.username,
      displayName: this.buildDisplayName(user),
    });
  }

  private buildDisplayName(user: { first_name?: string; last_name?: string; nickname?: string; username?: string }): string {
    const parts = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
    if (parts) return parts;
    if (user.nickname) return user.nickname;
    return user.username || "unknown";
  }

  private isAllowedUser(userId: string): boolean {
    if (!this.allowedUsers || this.allowedUsers.size === 0) return true;
    const user = this.users.get(userId);
    const candidates = [userId, user?.userName, user?.displayName].filter(Boolean) as string[];
    for (const candidate of candidates) {
      const normalized = normalizeUserToken(candidate);
      if (this.allowedUsers.has(normalized)) return true;
    }
    return false;
  }

  private async backfillAllChannels(): Promise<void> {
    const channels = await this.getJson<MattermostChannel[]>("/users/me/channels");
    for (const channel of channels) {
      this.channels.set(channel.id, channel);
      await this.backfillChannel(channel.id);
    }
  }

  private async backfillChannel(channelId: string): Promise<number> {
    const existingTs = this.getExistingTimestamps(channelId);
    const lastTs = this.store.getLastTimestamp(channelId);
    const since = lastTs ? Number.parseInt(lastTs, 10) : undefined;

    let page = 0;
    const maxPages = 3;
    const perPage = 200;
    const allPosts: MattermostPost[] = [];

    while (page < maxPages) {
      const params: Record<string, string | number> = { per_page: perPage, page };
      if (since) params.since = since;
      const response = await this.getJson<PostsResponse>(`/channels/${channelId}/posts`, params);
      const pagePosts = response.order.map((id) => response.posts[id]).filter(Boolean);
      if (pagePosts.length === 0) break;
      allPosts.push(...pagePosts);
      if (pagePosts.length < perPage) break;
      page += 1;
    }

    const relevantPosts = allPosts.filter((post) => {
      const ts = post.create_at.toString();
      if (!post.create_at || existingTs.has(ts)) return false;
      if (post.type?.startsWith("system_")) return false;
      return true;
    });

    if (relevantPosts.length === 0) return 0;
    relevantPosts.sort((a, b) => a.create_at - b.create_at);

    for (const post of relevantPosts) {
      const user = post.user_id === this.botUserId ? undefined : await this.getJson<any>(`/users/${post.user_id}`);
      const attachments = post.file_ids
        ? await this.store.processAttachments(channelId, post.file_ids, post.create_at.toString())
        : [];
      this.logToFile(channelId, {
        date: new Date(post.create_at).toISOString(),
        ts: post.create_at.toString(),
        user: post.user_id,
        userName: user?.username,
        displayName: user ? this.buildDisplayName(user) : undefined,
        text: post.message,
        attachments,
        isBot: post.user_id === this.botUserId,
      });
    }

    logInfo(`[${channelId}] Backfilled ${relevantPosts.length} posts`);
    return relevantPosts.length;
  }

  private getExistingTimestamps(channelId: string): Set<string> {
    const ts = new Set<string>();
    const logPath = join(this.workingDir, channelId, "log.jsonl");
    if (!existsSync(logPath)) return ts;

    try {
      const content = readFileSync(logPath, "utf-8").trim();
      if (!content) return ts;
      const lines = content.split("\n");
      for (const line of lines) {
        try {
          const message = JSON.parse(line) as { ts?: string };
          if (message.ts) ts.add(message.ts);
        } catch {
          // ignore
        }
      }
    } catch {
      return ts;
    }

    return ts;
  }

  private buildWebSocketUrl(baseUrl: string): string {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/api/v4/websocket";
    return url.toString();
  }

  private buildApiUrl(path: string, params?: Record<string, string | number>): string {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}/api/v4${normalized}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async getJson<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    const response = await fetch(this.buildApiUrl(path, params), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    return (await response.json()) as T;
  }

  private async postJson<T>(path: string, payload: object): Promise<T> {
    const response = await fetch(this.buildApiUrl(path), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    return (await response.json()) as T;
  }

  private async putJson<T>(path: string, payload: object): Promise<T> {
    const response = await fetch(this.buildApiUrl(path), {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    return (await response.json()) as T;
  }

  private async deleteJson(path: string): Promise<void> {
    const response = await fetch(this.buildApiUrl(path), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeUserToken(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^@/, "").toLowerCase();
}
