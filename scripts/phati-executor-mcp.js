#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Luna só pelo wrapper OpenCode (o Hermes saiu do caminho do Luna em 2026-12-28); o MCP não usa shell.
const WRAPPER = path.join(__dirname, 'phati-executor-deepseek');

function resposta(id, result, error) {
  return JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) });
}

function executar(id, args, chamarWrapper = spawnSync) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    return resposta(id, null, { code: -32602, message: 'arguments deve ser um array de strings' });
  }
  const processo = chamarWrapper(WRAPPER, args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  if (processo.error) return resposta(id, null, { code: -32000, message: processo.error.message });
  return resposta(id, {
    content: [{ type: 'text', text: String(processo.stdout || '') + String(processo.stderr || '') }],
    isError: processo.status !== 0,
  });
}

function iniciar() {
  process.stdin.setEncoding('utf8');
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let fim;
    while ((fim = buffer.indexOf('\n')) >= 0) {
      const linha = buffer.slice(0, fim); buffer = buffer.slice(fim + 1);
      if (!linha.trim()) continue;
      let pedido;
      try { pedido = JSON.parse(linha); } catch {
        process.stdout.write(resposta(null, null, { code: -32700, message: 'JSON inválido' }) + '\n');
        continue;
      }
      if (!pedido || typeof pedido !== 'object' || Array.isArray(pedido)) {
        process.stdout.write(resposta(null, null, { code: -32600, message: 'pedido inválido' }) + '\n');
        continue;
      }
      if (pedido.method === 'initialize') {
        process.stdout.write(resposta(pedido.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'phati-executor', version: '1' } }) + '\n');
      } else if (pedido.method === 'notifications/initialized') {
        continue;
      } else if (pedido.method === 'tools/list') {
        process.stdout.write(resposta(pedido.id, { tools: [{ name: 'phati_executor', description: 'Chama o wrapper de executor com argumentos em array.', inputSchema: { type: 'object', properties: { arguments: { type: 'array', items: { type: 'string' } } }, required: ['arguments'], additionalProperties: false } }] }) + '\n');
      } else if (pedido.method === 'tools/call' && pedido.params?.name === 'phati_executor') {
        // tools/call manda params.arguments = objeto do inputSchema; o campo `arguments` é o array.
        const argumentos = pedido.params.arguments;
        process.stdout.write(executar(pedido.id, argumentos && typeof argumentos === 'object' ? argumentos.arguments : undefined) + '\n');
      } else if (pedido.id !== undefined) {
        process.stdout.write(resposta(pedido.id, null, { code: -32601, message: 'método não suportado' }) + '\n');
      }
    }
  });
}

if (require.main === module) iniciar();

module.exports = { executar };
