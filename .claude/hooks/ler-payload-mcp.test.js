// Suíte da tradução da chamada MCP do executor (ler-payload.js, traduzirMcp). Rodar:
// `node --test ler-payload-mcp.test.js` dentro de .claude/hooks.
//
// Antes da correção, o MCP `mcp__phati-executor__phati_executor` não casava com nenhum gate
// (delegar, autorização, análise, pico): passava com --aprovado, --pico-aprovado e
// --deploy-phati-dev sem checagem (auditoria 2026-12-28, achado 1). Agora o payload vira a forma
// Bash equivalente e os mesmos gates decidem. Os testes ponta a ponta usam o stdin, como o Claude Code.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { traduzirMcp } = require('./ler-payload.js');

const FERRAMENTA = 'mcp__phati-executor__phati_executor';
const RAIZ = path.resolve('/projeto');
const mcp = (arguments_, extra = {}) => JSON.stringify({
  hook_event_name: 'PreToolUse',
  tool_name: FERRAMENTA,
  tool_input: { arguments: arguments_ },
  session_id: 'sessao-mcp-teste',
  cwd: RAIZ,
  ...extra,
});

function gate(nome, payload, ambiente = {}) {
  const env = { ...process.env, ...ambiente };
  const r = spawnSync('node', [path.join(__dirname, nome)], { input: payload, encoding: 'utf8', timeout: 10000, env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test('payload que não é do MCP do executor passa sem mudança', () => {
  const bash = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } });
  assert.equal(traduzirMcp(bash), bash);
  assert.equal(traduzirMcp('nao é json'), 'nao é json');
});

test('argumentos do MCP viram comando Bash com cada argumento entre aspas simples', () => {
  const t = JSON.parse(traduzirMcp(mcp(['--luna', RAIZ, "tarefa com 'aspas' e $(id)"])));
  assert.equal(t.tool_name, 'Bash');
  assert.equal(t.tool_input.command, `phati-executor-deepseek '--luna' '${RAIZ}' 'tarefa com '\\''aspas'\\'' e $(id)'`);
});

test('argumento que não é array de strings vira comando que nenhum gate libera', () => {
  for (const invalido of [undefined, 'texto', [1, 2], null]) {
    const t = JSON.parse(traduzirMcp(mcp(invalido)));
    assert.equal(t.tool_input.command, 'mcp-argumentos-invalidos');
  }
});

test('resposta MCP vira stdout para o executor-padrao-gate ler a falha recuperável do Luna', () => {
  const payload = mcp(['--luna', RAIZ, 'x'], {
    hook_event_name: 'PostToolUse',
    tool_response: { content: [{ type: 'text', text: 'status: indisponivel\n' }, { type: 'text', text: 'motivo: x' }] },
  });
  const t = JSON.parse(traduzirMcp(payload));
  assert.equal(t.tool_response.stdout, 'status: indisponivel\nmotivo: x');
});

test('ponta a ponta: chamada MCP ao wrapper com substituição de comando em tarefa passa (sem shell, é texto)', () => {
  // O MCP não usa shell: `$(id)` chega como texto literal, entre aspas simples na forma Bash.
  assert.equal(gate('delegar-executor-gate.js', mcp(['--luna', RAIZ, '$(id)'])), null);
});

test('ponta a ponta: MCP com argumento inválido é negado pelo delegar-executor-gate', () => {
  const v = gate('delegar-executor-gate.js', mcp('não é array'));
  assert.equal(v.permissionDecision, 'deny');
});

test('ponta a ponta: MCP com --aprovado de commit pede autorização nominal (autorizacao-gate)', () => {
  // Sessão principal (CLAUDECODE=1 herdado): nega com o pedido `Aprovar: <comando traduzido>`, sem `ask`.
  const v = gate('autorizacao-gate.js', mcp(['--luna', '--aprovado', 'git commit -m x', RAIZ, 'tarefa']), { CLAUDECODE: '1' });
  assert.equal(v.permissionDecision, 'deny');
  assert.match(v.permissionDecisionReason, /commit-sem-autorizacao/);
  assert.match(v.permissionDecisionReason, /Aprovar: phati-executor-deepseek '--luna'/);
});

test('ponta a ponta: MCP com --aprovado de merge pede autorização nominal (autorizacao-gate)', () => {
  const v = gate('autorizacao-gate.js', mcp(['--luna', '--aprovado', 'gh pr merge 1', RAIZ, 'tarefa']), { CLAUDECODE: '1' });
  assert.equal(v.permissionDecision, 'deny');
  assert.match(v.permissionDecisionReason, /merge-sem-autorizacao/);
});

test('ponta a ponta: --aprovado com push para dev é texto para o executor, não comando deste gate', () => {
  // O wrapper não executa o texto de --aprovado: ele só o entrega ao executor como aprovação. O
  // push que o executor tentar cai no gate do próprio executor (push-proibido). Aqui o veredito é nulo.
  assert.equal(gate('autorizacao-gate.js', mcp(['--luna', '--aprovado', 'git push origin dev', RAIZ, 'tarefa'])), null);
});

// Barreira: todo gate que roda no Bash (PreToolUse e PostToolUse) também tem de rodar na chamada
// MCP do executor. Sem isto, um gate novo no matcher "Bash" volta a deixar o MCP passar.
test('settings.json: todo hook de Bash também casa com o MCP do executor', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'settings.json'), 'utf8'));
  for (const evento of ['PreToolUse', 'PostToolUse']) {
    const grupos = settings.hooks[evento] || [];
    const comandosDo = (ferramenta) => grupos
      .filter((g) => g.matcher.split('|').includes(ferramenta))
      .flatMap((g) => g.hooks.map((h) => h.command));
    const doMcp = comandosDo(FERRAMENTA);
    for (const comando of comandosDo('Bash')) {
      assert.ok(doMcp.includes(comando), `${evento}: ${comando} não casa com o MCP`);
    }
  }
});
