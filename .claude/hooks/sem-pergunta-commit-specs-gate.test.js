// Suíte do sem-pergunta-commit-specs-gate. Rodar: `node --test sem-pergunta-commit-specs-gate.test.js` dentro de .claude/hooks.
// Só texto de pergunta: nenhum arquivo real é lido nem alterado.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gate = require('./sem-pergunta-commit-specs-gate.js');

const HOOK = path.join(__dirname, 'sem-pergunta-commit-specs-gate.js');

// Monta o payload de AskUserQuestion com uma pergunta só.
function pergunta({ question = 'Pergunta?', header = 'Cabeçalho', labels = ['Sim', 'Não'], descriptions = ['', ''] } = {}) {
  return {
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [{
        question,
        header,
        multiSelect: false,
        options: labels.map((label, i) => ({ label, description: descriptions[i] || '' })),
      }],
    },
  };
}

function negada(payload) {
  return gate.decidir(payload) !== null;
}

test('nega pergunta que liga commit ao phati-specs no texto da pergunta', () => {
  assert.equal(negada(pergunta({ question: 'Quer commitar as docs no phati-specs?' })), true);
});

test('nega commit/push de specs quando o termo está no header, na label ou na description', () => {
  assert.equal(negada(pergunta({ header: 'Commit', labels: ['Commit em specs', 'Não'] })), true);
  assert.equal(negada(pergunta({ labels: ['Sim', 'Não'], descriptions: ['push do repo specs', ''] })), true);
});

test('nega com caixa e acento variados e com termos de specs (spec, .specify, sessões, docs da 017)', () => {
  assert.equal(negada(pergunta({ question: 'COMMIT no PHATI-SPECS agora?' })), true);
  assert.equal(negada(pergunta({ question: 'Fazer push da spec 017 no phati-specs?' })), true);
  assert.equal(negada(pergunta({ question: 'Fazer push de specs/017/spec.md?' })), true);
  assert.equal(negada(pergunta({ question: 'Commit de .specify/memory/decisions.md?' })), true);
  assert.equal(negada(pergunta({ question: 'Commitar as sessões?' })), true);
  assert.equal(negada(pergunta({ question: 'Commitar as sessoes?' })), true);
  assert.equal(negada(pergunta({ question: 'Comitar docs da 017?' })), true);
  assert.equal(negada(pergunta({ question: 'Empurrar as docs da 017 para main?' })), true);
});

test('nega quando o termo de commit e o de specs estão só nas opções', () => {
  assert.equal(negada(pergunta({ labels: ['Commitar o phati-specs', 'Não'] })), true);
});

test('passa commit de phati-dev, sem termo de specs', () => {
  assert.equal(negada(pergunta({ question: 'Commit no phati-dev do fix/gate?', labels: ['Commitar', 'Não'], descriptions: ['branch feat/x', ''] })), false);
});

test('passa pergunta de deploy, aprovação e merge sem commit de specs', () => {
  assert.equal(negada(pergunta({ question: 'Aprovar deploy dev?', labels: ['Aprovar deploy dev', 'Não agora'] })), false);
  assert.equal(negada(pergunta({ question: 'Merge da PR #167 no dev?', labels: ['Fazer merge', 'Não'] })), false);
});

test('passa commit do phati-dev que cita a spec 017 como referência (caso real da fase 5)', () => {
  assert.equal(negada(pergunta({ question: 'Autoriza o commit desta fase no phati-dev?', header: 'Commit', labels: ['Sim', 'Não'] })), false);
  assert.equal(negada(pergunta({ question: 'Autoriza o commit da spec 017 (fase 5) no phati-dev?', labels: ['Sim', 'Não'] })), false);
});

test('passa pergunta que cita specs sem commit ou push', () => {
  assert.equal(negada(pergunta({ question: 'A spec 017 está correta?', labels: ['Sim', 'Não'] })), false);
});

test('passa quando commit e specs aparecem em perguntas diferentes (o critério é por pergunta)', () => {
  const payload = {
    tool_input: {
      questions: [
        { question: 'Commit do phati-dev?', options: [{ label: 'Sim' }] },
        { question: 'Revisar a spec 017?', options: [{ label: 'Sim' }] },
      ],
    },
  };
  assert.equal(negada(payload), false);
});

test('nega quando a segunda pergunta de uma lista é a que liga commit ao specs', () => {
  const payload = {
    tool_input: {
      questions: [
        { question: 'Seguir?', options: [{ label: 'Sim' }] },
        { question: 'Commit do phati-specs?', options: [{ label: 'Sim' }] },
      ],
    },
  };
  assert.equal(negada(payload), true);
});

test('payload sem perguntas ou com forma inesperada não nega (sem texto, sem o que negar)', () => {
  assert.equal(gate.decidir({}), null);
  assert.equal(gate.decidir({ tool_input: {} }), null);
  assert.equal(gate.decidir({ tool_input: { questions: 'texto solto sem commit' } }), null);
  assert.equal(gate.decidir(null), null);
});

test('texto colhido de forma profunda (aninhado) também conta', () => {
  const payload = { tool_input: { questions: [{ question: 'Seguir?', options: [{ label: 'Sim', extra: { dica: 'commitar a sessões' } }] }] } };
  assert.equal(negada(payload), true);
});

test('normalizar tira acento e caixa', () => {
  assert.equal(gate.normalizar('SESSÕES Commitár'), 'sessoes commitar');
});

test('hook real: pergunta de commit de specs sai com permissionDecision deny em uma linha', () => {
  const entrada = JSON.stringify(pergunta({ question: 'Commitar o phati-specs?' }));
  const r = spawnSync(process.execPath, [HOOK], { input: entrada, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(saida.hookSpecificOutput.permissionDecisionReason, /regra do mantenedor 2026-12-11/);
  assert.equal(saida.hookSpecificOutput.permissionDecisionReason.includes('\n'), false);
});

test('hook real: pergunta de commit do phati-dev passa sem saída', () => {
  const entrada = JSON.stringify(pergunta({ question: 'Commit no phati-dev?' }));
  const r = spawnSync(process.execPath, [HOOK], { input: entrada, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('hook real: JSON inválido é fail-open (rc 0, sem decisão)', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'isto não é json', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});
