export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null | Array<{ type: string; text?: string }>;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
};
export type Context = {
  session_id: string;
  context_version: string;
  messages: Message[];
  [key: string]: unknown;
};
export type RequestSpec = {
  path: string;
  headers?: Record<string, string>;
  auth?: { header: string; prefix?: string };
  body: unknown;
};
export type Delta = {
  text?: string;
  reasoning?: string;
  tool_calls?: Array<{ index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
  finish_reason?: string;
  done?: boolean;
};
export type Profile = {
  adapter: string;
  base_url: string;
  credential_env?: string;
  credential_file?: string;
  options: { model: string; max_output_tokens: number; temperature?: number; [key: string]: unknown };
};
