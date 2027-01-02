'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const mcp = require('./phati-executor-mcp.js');

const SERVIDOR = path.join(__dirname, 'phati-executor-mcp.js');

// Sem configuração local: o wrapper não lê ~/.config/phati-executores nesta suíte.
function chamada(pedidos) {
  return new Promise((resolve) => {
    const env = { ...process.env, PHATI_EXECUTORES_CONFIG: path.join(__dirname, 'sem-configuracao.env') };
    delete env.PHATI_LUNA_PERFIL;
    delete env.PHATI_DEEPSEEK_PERFIL;
    env.PHATI_OPENCODE_BIN = '/nao/existe/opencode';
    const processo = spawn(process.execPath, [SERVIDOR], { env });
    let saida = '';
    processo.stdout.on('data', (chunk) => { saida += chunk; });
    processo.stdin.end(pedidos.map((pedido) => JSON.stringify(pedido)).join('\n') + '\n');
    processo.on('close', () => resolve(saida.trim().split('\n').map((linha) => JSON.parse(linha))));
  });
}

test('MCP stdio lista uma ferramenta e rejeita argumentos que não sejam array', async () => {
  const respostas = await chamada([
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'phati_executor', arguments: 'shell proibido' } },
  ]);
  assert.equal(respostas[0].result.serverInfo.name, 'phati-executor');
  assert.equal(respostas[1].result.tools[0].name, 'phati_executor');
  assert.equal(respostas[2].error.code, -32602);
});

test('MCP encaminha os argumentos do wrapper em array e propaga rc e saída', () => {
  let chamadaWrapper;
  const resposta = JSON.parse(mcp.executar(1, ['--luna', '/nao/existe/phati', 'tarefa'], (...args) => {
    chamadaWrapper = args;
    return { stdout: 'saída sintética', stderr: 'aviso sintético', status: 3 };
  }));
  assert.equal(chamadaWrapper[0], path.join(__dirname, 'phati-executor-deepseek'));
  assert.deepEqual(chamadaWrapper[1], ['--luna', '/nao/existe/phati', 'tarefa']);
  assert.equal(chamadaWrapper[2].encoding, 'utf8');
  assert.equal(resposta.result.isError, true);
  assert.equal(resposta.result.content[0].text, 'saída sintéticaaviso sintético');
});

test('MCP recusa arguments.arguments que não seja array de strings (formato real do tools/call)', async () => {
  const respostas = await chamada([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'phati_executor', arguments: { arguments: ['--luna', 7] } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'phati_executor', arguments: { arguments: 'texto' } } },
  ]);
  assert.equal(respostas[0].error.code, -32602);
  assert.equal(respostas[1].error.code, -32602);
});

test('MCP recusa nome de ferramenta desconhecido sem executar nada', async () => {
  const respostas = await chamada([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell', arguments: ['ls'] } },
  ]);
  assert.equal(respostas[0].error.code, -32601);
});

test('MCP não encerra com uma linha JSON null e continua processando o pedido seguinte', async () => {
  const respostas = await chamada([
    null,
    { jsonrpc: '2.0', id: 9, method: 'initialize' },
  ]);
  assert.equal(respostas[0].error.code, -32600);
  assert.equal(respostas[1].result.serverInfo.name, 'phati-executor');
});

test('MCP limita spawnSync acima de 1 MB e devolve saída longa sem erro de buffer', () => {
  const texto = 'x'.repeat(1024 * 1024 + 1);
  let opcoes;
  const resposta = JSON.parse(mcp.executar(10, ['--luna'], (_comando, _args, recebido) => {
    opcoes = recebido;
    return { stdout: texto, stderr: '', status: 0 };
  }));
  assert.ok(opcoes.maxBuffer > 1024 * 1024);
  assert.equal(resposta.result.content[0].text.length, texto.length);
});
