#!/usr/bin/env node
// Gate de fechamento de fase de spec (AGENTS.md §Decisão, pausa e dúvida; regra do mantenedor, 2026-12-10):
// fase fechada não tem tarefa aberta nem pendência. Lê specs/*/tasks.md (repo phati-specs, por symlink em specs/).
//
// Convenção (mínima, lida do formato real do tasks.md da 017):
//   - Fase fechada = linha `Fase N: fechada` (opcionalmente em negrito) dentro do corpo da fase, isto é, entre o
//     heading `## Fase N — ...` e o próximo heading `## `. Sem a linha, a fase é aberta e o gate não a julga.
//   - Em fase fechada, toda tarefa `- [ ]` precisa de uma marca literal:
//       `ORDEM-DO-MANTENEDOR: AAAA-MM-DD` (ordem expressa do mantenedor, com data), ou
//       `MOVIDA: T<fase>.<n>` apontando tarefa que exista no mesmo tasks.md (tela já ordenada pelo AGENTS §SDD).
//   - Em fase fechada, nenhum token de pendência: "pergunta aberta", "decisão pendente", "Não alterado",
//     "PENDENTE", "a decidir", "TODO" (texto literal, caixa exata). Exceção: a linha com ORDEM válida ou com
//     MOVIDA de destino existente isenta os tokens dela (a ordem do mantenedor já resolve a pendência).
//
// Saída: `arquivo:linha:motivo` por achado; rc 0 sem achado, rc 1 com achado, rc 2 para uso errado.
// Sem o diretório de specs (CI público, que não tem o symlink) → rc 0 com aviso "specs não disponíveis".
// Falha aberta não existe aqui: erro inesperado sai com rc 2, e o hook de Bash trata qualquer rc fora de 0 e 1 como negação.
//
// Decisão: gate em script, lido pelo hook fase-sem-pendencia-gate (PreToolUse Bash) · fonte: https://code.claude.com/docs/en/hooks
// (PreToolUse, permissionDecision deny), conferido em 2026-12-11 · escalável: uma convenção para todas as specs, sem
// lista de fases · robusto: testado no fechado, no aberto e nos tokens (scripts/fase-sem-pendencia.test.js) · dinâmico:
// o estado vem do próprio tasks.md (marcador e checkboxes), não de constante no código.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DIR_SPECS_PADRAO = path.resolve(__dirname, '..', 'specs');
const TOKENS_DE_PENDENCIA = ['pergunta aberta', 'decisão pendente', 'Não alterado', 'PENDENTE', 'a decidir', 'TODO'];
const RE_HEADING_FASE = /^##\s+Fase\s+([0-9][0-9a-zA-Z.]*)\s/;
const RE_HEADING = /^##\s/;
const RE_FECHADA = /^\s*(?:\*\*)?Fase\s+([0-9][0-9a-zA-Z.]*):\s*fechada\s*(?:\*\*)?\s*$/;
// Checkbox e ID são lidos em duas etapas: a linha é tarefa se tiver `- [ ]` ou `- [x]`; o ID vem logo depois, com ou sem
// negrito (`T1.1` ou `**T1.1**`). Tarefa sem ID reconhecível devolve id null e é reprovada se estiver aberta em fase fechada.
const RE_CHECKBOX = /^\s*- \[( |x)\] (.*)$/;
const RE_ID_TAREFA = /^(?:\*\*)?([A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)\*{0,2}/;
const RE_ORDEM = /ORDEM-DO-MANTENEDOR: \d{4}-\d{2}-\d{2}/;
const RE_MOVIDA = /MOVIDA: ([A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)/g;
const RE_SPEC = /^\d{3}[a-z]?-/;

// Devolve { marca, id } da linha de tarefa, ou null se a linha não é checkbox.
function lerTarefa(linha) {
  const caixa = RE_CHECKBOX.exec(linha);
  if (!caixa) return null;
  const id = RE_ID_TAREFA.exec(caixa[2]);
  return { marca: caixa[1], id: id ? id[1] : null };
}

// Lê um tasks.md e devolve os achados. Função pura: recebe o texto, não o arquivo.
function analisarTasks(texto) {
  const linhas = texto.split(/\r?\n/);
  const idsDeTarefa = new Set();
  // Cada `## ` abre um bloco; bloco de fase tem id, bloco de outro heading não é fase (não é julgado).
  const blocos = [];
  linhas.forEach((linha, i) => {
    if (RE_HEADING.test(linha)) {
      const fase = RE_HEADING_FASE.exec(linha);
      blocos.push({ id: fase ? fase[1] : null, inicio: i, fim: linhas.length, fechada: false });
      if (blocos.length > 1) blocos[blocos.length - 2].fim = i;
    }
    const tarefa = lerTarefa(linha);
    if (tarefa && tarefa.id) idsDeTarefa.add(tarefa.id);
    const fechada = RE_FECHADA.exec(linha);
    const bloco = blocos[blocos.length - 1];
    if (fechada && bloco && bloco.id === fechada[1]) bloco.fechada = true;
  });

  const achados = [];
  for (const fase of blocos.filter((b) => b.id !== null)) {
    if (!fase.fechada) continue;
    for (let i = fase.inicio; i < fase.fim; i++) {
      const linha = linhas[i];
      const numero = i + 1;
      const tarefa = lerTarefa(linha);
      const marcas = [...linha.matchAll(RE_MOVIDA)].map((m) => m[1]);
      const temOrdem = RE_ORDEM.test(linha);
      if (tarefa && tarefa.marca === ' ' && !temOrdem && marcas.length === 0) {
        const quem = tarefa.id ? `tarefa ${tarefa.id}` : 'tarefa sem ID reconhecível';
        achados.push({ linha: numero, motivo: `fase ${fase.id} fechada: ${quem} está [ ] sem ORDEM-DO-MANTENEDOR: AAAA-MM-DD nem MOVIDA: T<fase>.<n>` });
      }
      for (const marca of marcas) {
        if (!idsDeTarefa.has(marca)) {
          achados.push({ linha: numero, motivo: `fase ${fase.id} fechada: MOVIDA aponta para ${marca}, que não existe neste tasks.md` });
        }
      }
      // Linha com autorização válida (ORDEM com data, ou MOVIDA com todos os destinos existentes) isenta os tokens
      // dela: a ordem do mantenedor já é a pendência resolvida. Destino inexistente não isenta (reprova acima).
      const autorizada = temOrdem || (marcas.length > 0 && marcas.every((m) => idsDeTarefa.has(m)));
      if (autorizada) continue;
      for (const token of TOKENS_DE_PENDENCIA) {
        if (linha.includes(token)) {
          achados.push({ linha: numero, motivo: `fase ${fase.id} fechada: token de pendência "${token}"` });
        }
      }
    }
  }
  return achados;
}

// Varre o diretório de specs (ou só uma, com `spec`). Devolve { rc, saida }; não encerra o processo.
function executar({ dirSpecs = DIR_SPECS_PADRAO, spec = null } = {}) {
  if (!fs.existsSync(dirSpecs)) {
    return { rc: 0, saida: `aviso: specs não disponíveis em ${dirSpecs} (symlink ausente, CI público); gate não julgou nenhuma fase` };
  }
  const nomes = fs.readdirSync(dirSpecs).filter((n) => RE_SPEC.test(n)).sort();
  let escolhidas = nomes;
  if (spec !== null) {
    escolhidas = nomes.filter((n) => n === spec || n.startsWith(`${spec}-`));
    if (escolhidas.length === 0) return { rc: 2, saida: `uso: spec ${spec} não encontrada em ${dirSpecs}` };
  }
  const achados = [];
  for (const nome of escolhidas) {
    const arquivo = path.join(dirSpecs, nome, 'tasks.md');
    if (!fs.existsSync(arquivo)) continue;
    const texto = fs.readFileSync(arquivo, 'utf8');
    for (const a of analisarTasks(texto)) achados.push(`specs/${nome}/tasks.md:${a.linha}:${a.motivo}`);
  }
  if (achados.length) return { rc: 1, saida: `${achados.join('\n')}\nfase-sem-pendencia: ${achados.length} achado(s)` };
  return { rc: 0, saida: `fase-sem-pendencia: ok (${escolhidas.length} spec(s) lidas)` };
}

function argumentoSpec(argv) {
  const i = argv.indexOf('--spec');
  if (i < 0) return null;
  const valor = argv[i + 1];
  if (!valor || valor.startsWith('--')) return undefined;
  return valor;
}

module.exports = { analisarTasks, executar, argumentoSpec, TOKENS_DE_PENDENCIA, DIR_SPECS_PADRAO };

if (require.main === module) {
  const spec = argumentoSpec(process.argv.slice(2));
  if (spec === undefined) {
    process.stderr.write('uso: node scripts/fase-sem-pendencia.js [--spec NNN]\n');
    process.exit(2);
  }
  try {
    const { rc, saida } = executar({ spec });
    process.stdout.write(`${saida}\n`);
    process.exit(rc);
  } catch (erro) {
    process.stderr.write(`fase-sem-pendencia: erro inesperado: ${erro && erro.message}\n`);
    process.exit(2);
  }
}
