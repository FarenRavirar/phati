#!/usr/bin/env node
// caveman-resposta-final — Stop: cobra o ruleset `caveman ultracave` + `ponytail ultra`
// quando a resposta do turno é longa; resposta curta passa sem lembrete.
//
// POR QUE EXISTE
// Pedido do mantenedor em 2026-09-21: "crie um hook para te lembrar a cada vez
// que me der uma resposta final, lembrar de usar o caveman ultra".
//
// A cobertura que já existia (hooks globais em `~/.claude/hooks/`) é
// `caveman-activate.js` em `SessionStart` (matchers `startup`, `resume`,
// `clear`, `compact`) e `caveman-mode-tracker.js` em `UserPromptSubmit`. As
// duas chegam ANTES do trabalho. O buraco é o turno longo: entre o
// `UserPromptSubmit` e a resposta final cabem dezenas de chamadas de
// ferramenta, e o ruleset fica longe justamente onde a prosa é escrita.
//
// POR QUE `Stop` E NÃO `PostToolUse`
// Medido na doc oficial (2026-09-21, `code.claude.com/docs/en/hooks`): com
// `exit 0`, "For most events, Claude Code writes stdout to the debug log and
// doesn't show it in the transcript. The exceptions are `UserPromptSubmit`,
// `UserPromptExpansion`, `SessionStart`, and `PostModelSwitch`". `Stop` não
// está entre as exceções, então hook NÃO-bloqueante em `Stop` não alcança o
// modelo — escreve no log e não lembra nada. `PostToolUse` também não está na
// lista, e a própria doc o marca como "Can block? No" em `exit 2`.
//
// Sobra um canal medido: `exit 2` + stderr, que na tabela de `exit 2` da doc
// aparece como `Stop` | "Yes" | "Prevents Claude from stopping, continues the
// conversation". É o mesmo canal que o `registro-anti-compactacao.js` usa neste
// repo, com o raciocínio já registrado lá: `hookSpecificOutput` com
// `hookEventName: "Stop"` NÃO é membro da união e vaza JSON cru para o modelo.
//
// CUSTO ACEITO
// `exit 2` custa um turno extra: a resposta é reescrita no registro certo. Cobrar
// uma vez por parada é o que impede o laço (`stop_hook_active`).
//
// ⚠️ `stop_hook_active` NÃO impede o OUTRO hook `Stop` de cobrar na mesma
// parada. Medido 2026-09-21: este hook e o `registro-anti-compactacao`
// bloquearam juntos, cada um com `exit 2`. A flag corta a REPETIÇÃO do mesmo
// hook depois de uma parada já bloqueada, não a soma de hooks distintos.
//
// DECISÃO DO MANTENEDOR (2026-12-09): "fala porra nenhuma, exceto o que depende
// de mim em AskUserQuestion; só avisa quando está pronto". Antes, todo turno
// era bloqueado, e o agente escrevia "Continuando" só para passar pelo hook.
// Agora o hook usa a resposta final do turno: `last_assistant_message` do payload
// de `Stop` quando existir (string); sem o campo, junta os blocos `text` do último
// turno do assistente no `transcript_path` (desde a última mensagem do usuário) e:
//   - permite a parada se o texto for vazio (grava uma linha em stderr) ou tiver
//     1 linha só (decisão do mantenedor, 2026-12-18: mede linha, não caracteres);
//   - permite se o texto trouxer aviso de segurança, ação irreversível, ou falha
//     com comando e saída/rc (padrões em `RE_EXCECAO`), ou texto de
//     commit/doc/PR (que sai do chat e segue a skill git-e-deploy);
//   - bloqueia nos demais casos, com a mensagem `MOTIVO`.
// FALHA DE LEITURA (transcript ausente, JSON quebrado, formato desconhecido):
// permite a parada (fail-open, para não travar o turno) e escreve uma linha em
// stderr. Nunca lança exceção para fora.
// Fonte: doc oficial (code.claude.com/docs/en/hooks, conferida em 2026-12-10).
// A doc diz que o `transcript_path` pode atrasar em relação ao turno corrente e
// que, em `Stop`, o campo `last_assistant_message` traz o texto final direto.
// Decisão do coordenador (portão, 2026-12-10): usar `last_assistant_message`
// quando existir, e cair no transcript só quando o campo estiver ausente.
//
// COMO ESCAPAR
// Resposta de 1 linha (vocabulário: `sim`, `não`, `seguindo`, `continuando`) ou o
// que cabe nas exceções. Mais de 1 linha sem exceção: reescrever em 1 linha e
// perguntar por `AskUserQuestion`.
// FECHO DO PONYTAIL (decisão do mantenedor, 2026-12-21): o ponytail ultra manda
// fechar com "o que pulei e o risco". Aceita-se 2 linhas quando a 2ª (a última)
// começa com `Pulei`; corpo na 1ª linha. Fecho fora da última linha, ou 3 linhas,
// continua cobrado. O ponytail sobrepõe a regra de brevidade em caso de choque.

const fs = require('node:fs');
const { lerPayload } = require(require('node:path').join(__dirname, 'ler-payload.js'));

// Decisão do mantenedor (2026-12-18): a medida é 1 linha, não caracteres. Quem
// sabe o vocabulário é `sessao-regra-resposta.js` (REGRA); esta mensagem cita a
// mesma lista.

// Segurança, irreversível, falha com comando e saída/rc, commit/doc/PR.
const RE_SEGURANCA = /segurança|seguranca|segredo|vazad|vazament|credencial|senha|token/i;
const RE_IRREVERSIVEL = /irrevers[ií]vel|--amend|--force|push -f\b|push --delete|\bapag(ar|ue|ado)\b/i;
const RE_FALHA = /\brc\b|\bexit\b|\berro\b|\bfalha\b/i;
const RE_COMANDO_OU_SAIDA = /`[^`]+`|sa[ií]da|c[oó]digo/i;
// Fronteira de palavra e contexto: "pr" solto não conta; "PR #12", "docs/...", "x.md".
const RE_COMMIT_DOC_PR = /\b(commits?|pull request)\b|\bPR #?\d+|\bdocs?\/|\.md\b/i;
const RE_EXCECAO = [
  RE_SEGURANCA,
  RE_IRREVERSIVEL,
  RE_COMMIT_DOC_PR,
];

// Mensagem do bloqueio. Mantém a negação e `caveman ultracave` + `ponytail ultra`
// obrigatórios.
const MOTIVO =
  '[resposta-final] Resposta com mais de 1 linha. Reescreva: corpo em 1 linha (sim, não, seguindo, ' +
  'continuando; também ok, pronto, aguardo, parado) e fecho "Pulei: X. Risco: Y." na última. ' +
  'Dúvida do mantenedor: AskUserQuestion. Prosa só para segurança, irreversível, ' +
  'falha (com o erro e comando, saída ou rc), commit/doc/PR. ' +
  '`caveman ultracave` e `ponytail ultra` obrigatórios. Manter negação.';

/**
 * Texto da resposta final do turno. Prefere `last_assistant_message` do payload
 * de `Stop` (doc oficial: o transcript pode atrasar); sem o campo, lê o
 * transcript: blocos `text` dos registros `assistant` desde a última mensagem
 * real do usuário. Lança se o transcript não existir, se alguma linha não for
 * JSON, ou se nenhum registro tiver o formato.
 */
function textoDoTurno(entrada) {
  if (typeof entrada.last_assistant_message === 'string') return entrada.last_assistant_message.trim();
  const linhas = fs.readFileSync(entrada.transcript_path, 'utf8').split('\n').filter((l) => l.trim() !== '');
  const registros = linhas.map((l) => JSON.parse(l));
  if (!registros.some((r) => r && (r.type === 'user' || r.type === 'assistant'))) {
    throw new Error('formato desconhecido: sem registros user/assistant');
  }

  // Mensagem real do usuário: content em texto puro ou com bloco `text`. Resultado
  // de ferramenta (`tool_result`) não conta como início de turno.
  const ehMensagemUsuario = (r) => {
    if (r?.type !== 'user' || !r.message) return false;
    const c = r.message.content;
    return typeof c === 'string' || (Array.isArray(c) && c.some((b) => b?.type === 'text'));
  };
  let inicio = -1;
  registros.forEach((r, i) => {
    if (ehMensagemUsuario(r)) inicio = i;
  });

  const partes = [];
  for (const r of registros.slice(inicio + 1)) {
    if (r?.type !== 'assistant' || !Array.isArray(r.message?.content)) continue;
    for (const b of r.message.content) {
      if (b?.type === 'text' && typeof b.text === 'string') partes.push(b.text);
    }
  }
  return partes.join('\n').trim();
}

/** Permite a parada? Vazio, curto, palavra da lista, ou exceção de conteúdo. */
function podeParar(texto) {
  if (texto === '') {
    process.stderr.write('[resposta-final] resposta final vazia, parada permitida\n');
    return true;
  }
  if (!texto.includes('\n')) return true;
  if (RE_EXCECAO.some((re) => re.test(texto))) return true;
  if (RE_FALHA.test(texto) && RE_COMANDO_OU_SAIDA.test(texto)) return true;
  return cabeComFechoPonytail(texto);
}

/** 2 linhas, e a última é o fecho do ponytail (`Pulei: ... Risco: ...`). */
function cabeComFechoPonytail(texto) {
  const linhas = texto.split('\n');
  return linhas.length === 2 && /^Pulei\b/.test(linhas[1].trim());
}

lerPayload((bruto) => {
  // `lerPayload` entrega a string CRUA, não objeto — o parse é de quem chama.
  let entrada;
  try {
    entrada = JSON.parse(bruto);
  } catch (erro) {
    process.stderr.write(`[resposta-final] payload inválido, parada permitida: ${erro.message}\n`);
    process.exit(0);
  }

  // Trava de laço. O CC marca `stop_hook_active` quando a parada já foi
  // interrompida por hook — sem isto, toda resposta seria bloqueada de novo.
  if (entrada?.stop_hook_active) process.exit(0);

  let texto;
  try {
    texto = textoDoTurno(entrada);
  } catch (erro) {
    process.stderr.write(`[resposta-final] transcript ilegível, parada permitida: ${erro.message}\n`);
    process.exit(0);
  }

  if (podeParar(texto)) process.exit(0);

  // Canal: `exit 2` + stderr. `decision`/`reason` no stdout cobre o caminho
  // síncrono (`claude -p`).
  process.stderr.write(MOTIVO);
  process.stdout.write(JSON.stringify({ decision: 'block', reason: MOTIVO }));
  process.exit(2);
});
