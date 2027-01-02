#!/usr/bin/env node
// lockfile-gate — PreToolUse(Edit|Write|NotebookEdit): nega a edição manual de Cargo.lock e package-lock.json.
//
// Regra: o lockfile é gerado pelo cargo (Cargo.lock) e pelo npm (package-lock.json); edição à mão quebra a versão travada.
// Vale em qualquer pasta (basename), para qualquer ferramenta da lista. Não olha Bash: `cargo` e `npm` seguem livres.
// skills-lock.json tem script próprio e não entra aqui.
//
// Decisão: PreToolUse com permissionDecision deny, o mesmo molde do segredos-gate · fonte: https://code.claude.com/docs/en/hooks.md
// (PreToolUse, permissionDecision) · escalável: uma lista de nomes para todo o repositório · robusto: falha aberta só para
// payload que não é objeto (sem alvo não há o que negar); nome do arquivo sempre pelo basename · dinâmico: o nome vem do
// arquivo editado, sem caminho fixo.

'use strict';

const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const NEGADOS = new Set(['Cargo.lock', 'package-lock.json']);
const FERRAMENTAS = new Set(['Edit', 'Write', 'NotebookEdit']);

function decidir(entrada) {
  if (!entrada || typeof entrada !== 'object') return null;
  if (!FERRAMENTAS.has(entrada.tool_name)) return null;
  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
  const alvo = input.file_path ?? input.notebook_path;
  if (typeof alvo !== 'string' || alvo === '') return null;
  const base = path.basename(alvo.replace(/\\/g, '/'));
  if (!NEGADOS.has(base)) return null;
  const gerador = base === 'Cargo.lock' ? 'cargo' : 'npm';
  return `[lockfile-gate] ${base} não se edita à mão; deixe o ${gerador} atualizar o arquivo (cargo ou npm) e confira o resultado.`;
}

module.exports = { decidir, NEGADOS };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      process.exit(0); // payload malformado não derruba o turno
    }
    const motivo = decidir(entrada);
    if (motivo) {
      process.stdout.write(`${JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: motivo },
      })}\n`);
    }
    process.exit(0);
  });
}
