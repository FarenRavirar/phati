#!/usr/bin/env node
// aprovacao-clique — autorização de UM uso de um comando, dada pelo clique do mantenedor.
//
// Por que existe: o `ask` nativo não aparece no Orca (testado), então a sessão principal não tem onde
// receber o clique. O caminho que funciona é: o PreToolUse nega o comando com instrução para perguntar
// por AskUserQuestion (pergunta única `Aprovar: <comando exato>`, opções "Aprovar" e "Negar"); o clique
// em "Aprovar" grava a autorização (PostToolUse de AskUserQuestion); a próxima chamada do comando exato
// passa uma vez, dentro de 10 minutos.
//
// Regras: a resposta é lida pelo valor exato ("Aprovar"), nunca por frase. Tudo que não bate (Negar,
// texto livre, outra pergunta, comando com um caractere a mais, outra sessão, vencido) segue barrado.
// Falha fechado: erro de leitura ou de gravação barra, nunca libera. O consumo é atômico (unlink), então
// uma autorização vale para uma chamada só, mesmo com chamadas simultâneas.
//
// Estado: ~/.claude/state/aprovacao-clique/<session_id>-<sha256 do comando>.json. Só este módulo grava
// (o harness-executor-gate nega Edit, Write e Bash que tocam .claude/state).
//
// shortcut: a autorização é consumida na primeira chamada que passar pelo PreToolUse; se outro hook
// negar o mesmo comando depois, ela se perde e é preciso perguntar de novo. Upgrade: consumir no
// PostToolUse do Bash com sucesso.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const PREFIXO = 'Aprovar: ';
const RESPOSTA = 'Aprovar';
const VALIDADE_MS = 10 * 60 * 1000;
const SESSAO_VALIDA = /^[A-Za-z0-9_-]+$/;

function arquivoDe(home, sessao, comando) {
  const hash = crypto.createHash('sha256').update(comando, 'utf8').digest('hex');
  return path.join(home, '.claude', 'state', 'aprovacao-clique', `${sessao}-${hash}.json`);
}

function motivoPedido(comando) {
  return '[aprovacao-clique] Sem aprovação válida para este comando exato. Pergunte ao mantenedor por AskUserQuestion, '
    + 'com UMA pergunta cujo texto é exatamente a linha abaixo (sem alterar nenhum caractere), e as opções "Aprovar" e "Negar". '
    + 'Só a resposta "Aprovar" autoriza, uma vez, por 10 minutos; depois disso, reemita o mesmo comando.\n'
    + `${PREFIXO}${comando}`;
}

// PostToolUse de AskUserQuestion: grava a autorização só se a pergunta é `Aprovar: <comando>` e a resposta é "Aprovar".
function registrarAprovacao(entrada, home = os.homedir()) {
  try {
    if (!entrada || entrada.hook_event_name !== 'PostToolUse' || entrada.tool_name !== 'AskUserQuestion') return;
    const sessao = entrada.session_id;
    if (typeof sessao !== 'string' || !SESSAO_VALIDA.test(sessao)) return;
    const perguntas = entrada.tool_input?.questions;
    const respostas = entrada.tool_response?.answers;
    if (!Array.isArray(perguntas) || perguntas.length !== 1) return;
    if (!respostas || typeof respostas !== 'object' || Array.isArray(respostas)) return;
    const pergunta = perguntas[0]?.question;
    if (typeof pergunta !== 'string' || !pergunta.startsWith(PREFIXO)) return;
    if (!Object.hasOwn(respostas, pergunta) || respostas[pergunta] !== RESPOSTA) return;
    const comando = pergunta.slice(PREFIXO.length);
    if (!comando) return;
    const arquivo = arquivoDe(home, sessao, comando);
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    fs.writeFileSync(arquivo, JSON.stringify({ criadoEm: Date.now() }));
  } catch {
    // Falha fechado: sem registro, o comando segue barrado.
  }
}

// PreToolUse: null se o comando exato tem autorização válida (consumida agora); senão { permissionDecision, motivo }.
function pedirAprovacao(entrada, comando, home = os.homedir()) {
  const barrado = () => ({ permissionDecision: 'deny', motivo: motivoPedido(comando) });
  try {
    const sessao = entrada?.session_id;
    if (typeof comando !== 'string' || !comando) return barrado();
    if (typeof sessao !== 'string' || !SESSAO_VALIDA.test(sessao)) return barrado();
    const arquivo = arquivoDe(home, sessao, comando);
    const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    // Consumo atômico: só quem remove o arquivo fica com a autorização. Vencida ou inválida, também sai.
    fs.unlinkSync(arquivo);
    const idade = Date.now() - dados?.criadoEm;
    if (typeof dados?.criadoEm !== 'number' || !(idade >= 0 && idade <= VALIDADE_MS)) return barrado();
    return null;
  } catch {
    return barrado();
  }
}

module.exports = { pedirAprovacao, registrarAprovacao, arquivoDe, PREFIXO, RESPOSTA, VALIDADE_MS };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try { entrada = JSON.parse(raw); } catch { process.exit(0); }
    registrarAprovacao(entrada, process.env.HOME || os.homedir());
    process.exit(0);
  });
}
