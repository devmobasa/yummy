import type { OAuthCredentials } from "./types.js";

const decode = (value: string) => Buffer.from(value, "base64").toString("utf-8");
const CLIENT_ID = decode("SXYxLmI1MDdhMDhjODdlY2ZlOTg=");

const COPILOT_HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;

type DeviceCodeResponse = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  interval: number;
  expires_in: number;
};

type DeviceTokenSuccessResponse = {
  access_token: string;
  token_type?: string;
  scope?: string;
};

type DeviceTokenErrorResponse = {
  error: string;
  error_description?: string;
  interval?: number;
};

export type GitHubCopilotDevice = {
  domain: string;
  enterpriseDomain?: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
};

function normalizeDomain(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return url.hostname;
  } catch {
    return null;
  }
}

function getUrls(domain: string): {
  deviceCodeUrl: string;
  accessTokenUrl: string;
  copilotTokenUrl: string;
} {
  return {
    deviceCodeUrl: `https://${domain}/login/device/code`,
    accessTokenUrl: `https://${domain}/login/oauth/access_token`,
    copilotTokenUrl: `https://api.${domain}/copilot_internal/v2/token`,
  };
}

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${text}`);
  }
  return response.json();
}

async function startDeviceFlow(domain: string): Promise<DeviceCodeResponse> {
  const urls = getUrls(domain);
  const data = await fetchJson(urls.deviceCodeUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "GitHubCopilotChat/0.35.0",
    },
    body: JSON.stringify({
      client_id: CLIENT_ID,
      scope: "read:user",
    }),
  });

  if (!data || typeof data !== "object") {
    throw new Error("Invalid device code response");
  }

  const deviceCode = (data as Record<string, unknown>).device_code;
  const userCode = (data as Record<string, unknown>).user_code;
  const verificationUri = (data as Record<string, unknown>).verification_uri;
  const interval = (data as Record<string, unknown>).interval;
  const expiresIn = (data as Record<string, unknown>).expires_in;

  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    typeof verificationUri !== "string" ||
    typeof interval !== "number" ||
    typeof expiresIn !== "number"
  ) {
    throw new Error("Invalid device code response fields");
  }

  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    interval,
    expires_in: expiresIn,
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Login cancelled"));
      return;
    }

    const timeout = setTimeout(resolve, ms);

    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        reject(new Error("Login cancelled"));
      },
      { once: true },
    );
  });
}

async function pollForGitHubAccessToken(
  domain: string,
  deviceCode: string,
  intervalSeconds: number,
  expiresIn: number,
  signal?: AbortSignal,
): Promise<string> {
  const urls = getUrls(domain);
  const deadline = Date.now() + expiresIn * 1000;
  let intervalMs = Math.max(1000, Math.floor(intervalSeconds * 1000));

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new Error("Login cancelled");
    }

    const raw = await fetchJson(urls.accessTokenUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "GitHubCopilotChat/0.35.0",
      },
      body: JSON.stringify({
        client_id: CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });

    if (raw && typeof raw === "object" && typeof (raw as DeviceTokenSuccessResponse).access_token === "string") {
      return (raw as DeviceTokenSuccessResponse).access_token;
    }

    if (raw && typeof raw === "object" && typeof (raw as DeviceTokenErrorResponse).error === "string") {
      const err = (raw as DeviceTokenErrorResponse).error;
      if (err === "authorization_pending") {
        await abortableSleep(intervalMs, signal);
        continue;
      }

      if (err === "slow_down") {
        intervalMs += 5000;
        await abortableSleep(intervalMs, signal);
        continue;
      }

      throw new Error(`Device flow failed: ${err}`);
    }

    await abortableSleep(intervalMs, signal);
  }

  throw new Error("Device flow timed out");
}

export async function refreshGitHubCopilotToken(
  refreshToken: string,
  enterpriseDomain?: string,
): Promise<OAuthCredentials> {
  const domain = enterpriseDomain || "github.com";
  const urls = getUrls(domain);

  const raw = await fetchJson(urls.copilotTokenUrl, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${refreshToken}`,
      ...COPILOT_HEADERS,
    },
  });

  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid Copilot token response");
  }

  const token = (raw as Record<string, unknown>).token;
  const expiresAt = (raw as Record<string, unknown>).expires_at;

  if (typeof token !== "string" || typeof expiresAt !== "number") {
    throw new Error("Invalid Copilot token response fields");
  }

  return {
    refresh: refreshToken,
    access: token,
    expires: expiresAt * 1000 - 5 * 60 * 1000,
    enterpriseUrl: enterpriseDomain,
  };
}

export function normalizeGitHubCopilotDomain(input?: string): {
  domain: string;
  enterpriseDomain?: string;
} {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return { domain: "github.com" };

  const enterpriseDomain = normalizeDomain(trimmed);
  if (!enterpriseDomain) {
    throw new Error("Invalid GitHub Enterprise URL/domain");
  }

  return { domain: enterpriseDomain, enterpriseDomain };
}

export async function startGitHubCopilotDeviceFlow(inputDomain?: string): Promise<GitHubCopilotDevice> {
  const { domain, enterpriseDomain } = normalizeGitHubCopilotDomain(inputDomain);
  const device = await startDeviceFlow(domain);
  return {
    domain,
    enterpriseDomain,
    deviceCode: device.device_code,
    userCode: device.user_code,
    verificationUri: device.verification_uri,
    interval: device.interval,
    expiresIn: device.expires_in,
  };
}

export async function finishGitHubCopilotLogin(
  device: GitHubCopilotDevice,
  signal?: AbortSignal,
): Promise<OAuthCredentials> {
  const githubAccessToken = await pollForGitHubAccessToken(
    device.domain,
    device.deviceCode,
    device.interval,
    device.expiresIn,
    signal,
  );
  return refreshGitHubCopilotToken(githubAccessToken, device.enterpriseDomain);
}
