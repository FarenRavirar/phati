#!/usr/bin/env node
// sem-pergunta-commit-specs-gate — PreToolUse(AskUserQuestion): nega pergunta que sugere commit ou push do phati-specs.
//
// Regra do mantenedor (2026-12-11, "não se resolve lembrança com skill, sim com hook"): o repo phati-specs (symlink
// `specs`, `.specify`, `sessoes`, docs da spec) só recebe commit quando o mantenedor pede expressamente. O agente não
// pergunta nem sugere commit/push desse repo. Estava só em texto (AGENTS.md e skill git-e-deploy); agora é barreira.
//
// Critério: um mesmo question (texto da pergunta, header, label e description de cada opção, em qualquer nível do
// objeto) que traga um termo de commit/push E um termo de specs. Pergunta de commit do phati-dev, sem termo de
// specs, passa. A comparação é sem acento e sem caixa (NFD + remoção de marcas + minúsculas), então "sessões" e
// "Sessoes" casam igual.
//
// Fail-open só para JSON inválido do hook (payload ilegível não bloqueia trabalho, mesmo critério do
// fase-sem-pendencia-gate e do autorizacao-gate). Payload válido de forma inesperada não cai no fail-open: os textos
// são colhidos de qualquer forma, e forma sem texto não tem o que negar, então passa.
//
// Decisão: hook PreToolUse com permissionDecision "deny" · fonte: https://code.claude.com/docs/en/hooks (PreToolUse,
// permissionDecision, conferido em 2026-12-11) · escalável: um hook, um molde (ler-payload + decidir) · robusto: testado
// com negação, passe e JSON inválido em `sem-pergunta-commit-specs-gate.test.js` · dinâmico: os termos ficam em duas
// regras no topo, sem lista de pergunta ou de fase.

'use strict';

const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const RE_COMMIT = /\b(?:commit\w*|comitar|push\w*|empurrar)\b/;
// Alvo do commit é o repo phati-specs: o nome, o symlink `specs/` ou os caminhos/docs dele. `spec 017` sozinho é
// referência de spec (toda commit do phati-dev cita a spec), não alvo; por isso não entra aqui.
const RE_SPECS = /phati-specs|\bspecs\b|\.specify|\bsessoes\b|\bdocs?\b.{0,20}\b017\b/;
const MOTIVO = '[sem-pergunta-commit-specs-gate] regra do mantenedor 2026-12-11: não perguntar commit/push do phati-specs; só commita specs a pedido expresso do mantenedor.';

// Normaliza para comparar: sem acento, sem caixa.
function normalizar(texto) {
  return texto.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// Colhe todas as strings de um valor, em qualquer profundidade (forma do payload pode variar).
function colherTextos(valor, saida = []) {
  if (typeof valor === 'string') saida.push(valor);
  else if (Array.isArray(valor)) valor.forEach((v) => colherTextos(v, saida));
  else if (valor && typeof valor === 'object') Object.values(valor).forEach((v) => colherTextos(v, saida));
  return saida;
}

// Devolve null (passa) ou { motivo } (nega). Não encerra o processo: o teste chama direto.
function decidir(payload) {
  const entrada = payload && payload.tool_input;
  const perguntas = Array.isArray(entrada && entrada.questions) ? entrada.questions : [entrada];
  for (const pergunta of perguntas) {
    const texto = normalizar(colherTextos(pergunta).join('\n'));
    if (RE_COMMIT.test(texto) && RE_SPECS.test(texto)) return { motivo: MOTIVO };
  }
  return null;
}

module.exports = { decidir, normalizar, colherTextos };

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0); // JSON inválido do hook: fail-open, não trava a pergunta
    }
    let resultado;
    try {
      resultado = decidir(payload);
    } catch (erro) {
      resultado = { motivo: `${MOTIVO} (erro no gate: ${erro && erro.message}; negado por segurança)` };
    }
    if (resultado) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: resultado.motivo,
        },
      }));
    }
    process.exit(0);
  });
}
