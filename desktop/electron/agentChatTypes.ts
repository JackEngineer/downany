export type AgentChatConfig = { baseUrl: string; model: string; hasApiKey: boolean };
export type AgentChatConfigInput = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
};
export type AgentChatEndpoint = { url: string; token: string };
