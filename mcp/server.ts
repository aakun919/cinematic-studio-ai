// Package 8a-2 — Cinematic Studio AI MCP サーバー (stdio / JSON-RPC 2.0)
//
// - 依存ゼロ (Node 互換 API のみ)。Bun compile で単一バイナリ化する
//   (scripts/build-mcp-sidecar.sh)。Node でもそのまま動く
// - CINEMATIC_MCP_ROOTS 未設定時は起動を拒否する (安全側既定)
// - stdout は JSON-RPC 専用。診断は stderr へ

import { createInterface } from 'node:readline';
import { McpToolError } from './errors.ts';
import { loadRoots } from './roots.ts';
import { closeProject } from './projectStore.ts';
import {
  buildTools, callTool, MCP_SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS,
  type ToolContext,
} from './tools.ts';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
}

// クライアントが先に切断した場合の EPIPE で落ちないようにする
process.stdout.on('error', () => { process.exit(0); });

function send(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function sendResult(id: number | string | null | undefined, result: unknown): void {
  send({ jsonrpc: '2.0', id: id ?? null, result });
}

function sendError(id: number | string | null | undefined, code: number, message: string): void {
  send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

function main(): void {
  let ctx: ToolContext;
  try {
    ctx = { roots: loadRoots(), session: null };
  } catch (err) {
    const message = err instanceof McpToolError ? `[${err.code}] ${err.message}` : String(err);
    process.stderr.write(`cinematic-mcp: 起動できません: ${message}\n`);
    process.exit(1);
  }
  const tools = buildTools();

  const shutdown = (): void => {
    if (ctx.session) {
      try { closeProject(ctx.session, false); } catch { /* 終了時の後始末は best effort */ }
      ctx.session = null;
    }
  };
  process.on('SIGINT', () => { shutdown(); process.exit(0); });
  process.on('SIGTERM', () => { shutdown(); process.exit(0); });

  const rl = createInterface({ input: process.stdin });
  rl.on('close', () => { shutdown(); process.exit(0); });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const method = msg.method ?? '';

    if (method.startsWith('notifications/')) return; // 通知には応答しない

    switch (method) {
      case 'initialize': {
        const params = (msg.params ?? {}) as { protocolVersion?: string };
        const requested = params.protocolVersion;
        const negotiated = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(msg.id, {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: 'cinematic-mcp', version: MCP_SERVER_VERSION },
        });
        return;
      }
      case 'ping': {
        sendResult(msg.id, {});
        return;
      }
      case 'tools/list': {
        sendResult(msg.id, {
          tools: tools.map(t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
        return;
      }
      case 'tools/call': {
        const params = (msg.params ?? {}) as { name?: string; arguments?: unknown };
        if (typeof params.name !== 'string') {
          sendError(msg.id, -32602, 'Invalid params: name is required');
          return;
        }
        try {
          const payload = callTool(ctx, tools, params.name, params.arguments);
          sendResult(msg.id, {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: false,
          });
        } catch (err) {
          if (err instanceof McpToolError) {
            sendResult(msg.id, {
              content: [{
                type: 'text',
                text: JSON.stringify({ code: err.code, message: err.message, details: err.details }),
              }],
              isError: true,
            });
          } else {
            sendResult(msg.id, {
              content: [{
                type: 'text',
                text: JSON.stringify({ code: 'INTERNAL_ERROR', message: `内部エラー: ${String(err)}` }),
              }],
              isError: true,
            });
          }
        }
        return;
      }
      default: {
        if (!isNotification) sendError(msg.id, -32601, `Method not found: ${method}`);
      }
    }
  });
}

main();
