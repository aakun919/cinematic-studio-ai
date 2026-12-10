// Package 8a-2 — MCP ツールエラー (構造化: コード + 日本語メッセージ)

export class McpToolError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function invalidArgument(message: string, details?: Record<string, unknown>): McpToolError {
  return new McpToolError('INVALID_ARGUMENT', message, details);
}

export function notFound(what: string, id: string): McpToolError {
  return new McpToolError('NOT_FOUND', `${what} が見つかりません: ${id}`, { id });
}
