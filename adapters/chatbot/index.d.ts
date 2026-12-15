// Types for thumbgate/adapters/chatbot.
export interface ChatbotGuardOptions {
  cwd?: string;
  /** Map your tool call onto ThumbGate's tool vocabulary ({ tool_name, tool_input }). */
  mapToolCall?: (call: { toolName: string; args: Record<string, unknown> }) => { tool_name: string; tool_input: Record<string, unknown> };
  /** Redact secrets and instruction-like text from tool results. Default true. */
  scrub?: boolean;
  injection?: 'strip' | 'warn' | 'off';
  onBlock?: (info: { toolName: string; args: unknown; reason: string }) => void;
}
export interface ToolVerdict { allowed: boolean; reason: string }
export interface BlockedToolResult { blocked: true; reason: string; message: string }
export interface FeedbackDetails {
  context?: string; whatWentWrong?: string; whatToChange?: string; whatWorked?: string; tags?: string[];
}
export interface ChatbotGuard {
  check(call: { name: string; args?: Record<string, unknown> }): Promise<ToolVerdict>;
  scrub<T>(result: T): T;
  guardTools<T extends Record<string, (...args: any[]) => any>>(tools: T): { [K in keyof T]: (...args: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>> | BlockedToolResult> };
  feedback(signal: 'up' | 'down', details?: FeedbackDetails): { accepted: boolean; reason?: string; [key: string]: unknown };
}
export function createChatbotGuard(options?: ChatbotGuardOptions): ChatbotGuard;
export function createGuardServer(options?: ChatbotGuardOptions & { token?: string; host?: string }): import('node:http').Server;
