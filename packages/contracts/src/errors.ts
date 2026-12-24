export const ErrorCodes = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN_ORIGIN: "FORBIDDEN_ORIGIN",
  BAD_REQUEST: "BAD_REQUEST",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  SPEND_DENIED: "SPEND_DENIED",
  PROVIDER_ERROR: "PROVIDER_ERROR",
  ENGINE_DOWN: "ENGINE_DOWN",
  INTERNAL: "INTERNAL",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** Why a model did not answer. All but `your_limit` leave room for another model; none means the request itself was at fault. */
export type Why = "busy" | "used_up" | "key_refused" | "gone" | "down" | "not_allowed" | "your_limit";

const PROVIDERS: Record<string, string> = { "opencode-go": "OpenCode Go", openrouter: "OpenRouter", nvidia: "NVIDIA", deepseek: "DeepSeek", openai: "OpenAI", ollama: "Ollama", lmstudio: "LM Studio", experiential: "Experiential Labs" };

/** "nvidia/meta/llama" as a person would say it. */
export function modelText(route: string): string {
  const slash = route.indexOf("/");
  const kind = route.slice(0, slash);
  return slash < 0 ? route : `${route.slice(slash + 1)} from ${Object.hasOwn(PROVIDERS, kind) ? PROVIDERS[kind] : kind}`;
}

const WHY_TEXT: Record<Why, string> = {
  busy: "is busy",
  used_up: "reached its limit",
  key_refused: "did not accept the key. Check it in Settings, API keys",
  gone: "is no longer offered",
  down: "cannot be reached",
  not_allowed: "cannot be used yet. Check its key and plan in Settings, API keys",
  your_limit: "would go over a spending cap you set",
};

/** The time of day on this computer, such as 14:30. */
export function timeText(iso: string): string {
  const at = new Date(iso);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** One sentence without a full stop, the same in every client. */
export function whyText(route: string, why: Why, retryAt?: string): string {
  const time = retryAt && (why === "busy" || why === "used_up" || why === "down") ? `, try again at ${timeText(retryAt)}` : "";
  return `${modelText(route)} ${WHY_TEXT[why]}${time}`;
}

/** Travels in the details of an error. */
export interface Failure {
  why?: Why;
  retryAt?: string;
}

export function errorBody(err: unknown): { error: { code: string; message: string; details?: unknown } } {
  if (err instanceof ApiError) {
    return { error: { code: err.code, message: err.message, details: err.details } };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { error: { code: ErrorCodes.INTERNAL, message } };
}
