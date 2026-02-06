import { createHash, randomBytes } from "crypto";
import type { OAuthCredentials } from "./types.js";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const REDIRECT_URI = "http://localhost:1455/auth/callback";
const SCOPE = "openid profile email offline_access";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

type TokenResult =
  | { type: "success"; access: string; refresh: string; expires: number }
  | { type: "failed"; status?: number; message?: string };

type JwtPayload = {
  [JWT_CLAIM_PATH]?: {
    chatgpt_account_id?: string;
  };
  [key: string]: unknown;
};

export type OpenAICodexLoginState = {
  state: string;
  verifier: string;
  url: string;
};

function base64urlEncode(buffer: Buffer | Uint8Array): string {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64urlEncode(randomBytes(32));
  const challenge = base64urlEncode(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function createState(): string {
  return randomBytes(16).toString("hex");
}

export function startOpenAICodexLogin(): OpenAICodexLoginState {
  const { verifier, challenge } = createPkce();
  const state = createState();
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("scope", SCOPE);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("originator", "codex_cli_rs");
  return { state, verifier, url: url.toString() };
}

function parseAuthorizationInput(input: string): { code?: string; state?: string } {
  const value = input.trim();
  if (!value) return {};

  try {
    const url = new URL(value);
    return {
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
    };
  } catch {
    // not a URL
  }

  if (value.includes("#")) {
    const [code, state] = value.split("#", 2);
    return { code, state };
  }

  if (value.includes("code=")) {
    const params = new URLSearchParams(value);
    return {
      code: params.get("code") ?? undefined,
      state: params.get("state") ?? undefined,
    };
  }

  return { code: value };
}

function decodeJwt(token: string): JwtPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = parts[1] ?? "";
    const decoded = Buffer.from(payload, "base64").toString("utf-8");
    return JSON.parse(decoded) as JwtPayload;
  } catch {
    return null;
  }
}

function getAccountId(accessToken: string): string | null {
  const payload = decodeJwt(accessToken);
  const auth = payload?.[JWT_CLAIM_PATH];
  const accountId = auth?.chatgpt_account_id;
  return typeof accountId === "string" && accountId.length > 0 ? accountId : null;
}

async function exchangeAuthorizationCode(code: string, verifier: string): Promise<TokenResult> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    return { type: "failed", status: response.status, message: text };
  }

  const json = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  if (!json.access_token || !json.refresh_token || typeof json.expires_in !== "number") {
    return { type: "failed", message: "Token response missing fields" };
  }

  return {
    type: "success",
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
  };
}

export async function finishOpenAICodexLogin(
  state: OpenAICodexLoginState,
  input: string,
): Promise<OAuthCredentials> {
  const parsed = parseAuthorizationInput(input);
  if (parsed.state && parsed.state !== state.state) {
    throw new Error("State mismatch");
  }
  if (!parsed.code) {
    throw new Error("Missing authorization code");
  }

  const tokenResult = await exchangeAuthorizationCode(parsed.code, state.verifier);
  if (tokenResult.type !== "success") {
    throw new Error(`Token exchange failed${tokenResult.status ? ` (${tokenResult.status})` : ""}`);
  }

  const accountId = getAccountId(tokenResult.access);
  if (!accountId) {
    throw new Error("Failed to extract accountId from token");
  }

  return {
    access: tokenResult.access,
    refresh: tokenResult.refresh,
    expires: tokenResult.expires,
    accountId,
  };
}
