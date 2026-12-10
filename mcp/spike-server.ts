// Package 8a-0 スパイク: stdio JSON-RPC の最小サーバー (MCP initialize 相当)
// 目的は配布方式 (Node同梱 vs Bun compile) のサイズ・起動時間実測。
// 8a-2 で本実装へ置き換える。core の実関数を呼ぶことで束ね対象を実物にする。
import { createInterface } from 'node:readline';
import { parseProjectFile, PROJECT_FILE_VERSION } from '../src/core/projectFile.ts';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg: { id?: number; method?: string; params?: unknown };
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { server: 'cinematic-mcp-spike', projectFileVersion: PROJECT_FILE_VERSION } }) + '\n');
  } else if (msg.method === 'tools/call') {
    const params = msg.params as { name?: string; arguments?: { project?: unknown } } | undefined;
    if (params?.name === 'project_validate') {
      const parsed = parseProjectFile(params.arguments?.project);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { valid: parsed !== null, clips: parsed?.tracks.reduce((n, t) => n + t.clips.length, 0) ?? 0 } }) + '\n');
    }
  }
});
