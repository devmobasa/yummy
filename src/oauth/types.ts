export type OAuthProvider = "openai-codex" | "github-copilot";

export type OAuthCredentials = {
  access: string;
  refresh: string;
  expires: number;
  enterpriseUrl?: string;
  accountId?: string;
};
