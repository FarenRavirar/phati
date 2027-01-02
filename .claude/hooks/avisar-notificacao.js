#!/usr/bin/env node
// avisar-notificacao — Notification(permission_prompt|idle_prompt): avisa no terminal que o Claude Code precisa do mantenedor.
//
// Meio: a documentação oficial (https://code.claude.com/docs/en/hooks.md, seção "Emit terminal notifications") diz que o hook
// de Notification não tem /dev/tty e devolve a sequência em `terminalSequence`, que o Claude Code escreve no terminal. A
// lista aceita é OSC 0/1/2/9/99/777 e BEL. Usamos OSC 777 (notificação) e BEL (sino). Sem serviço externo e sem texto da
// conversa: a mensagem é fixa. Limite: não medi se o Termius (celular, Linux, sem ambiente gráfico) mostra OSC 777 ou o sino.
// Tipo desconhecido, payload vazio ou inválido: silêncio, rc 0.
//
// Decisão: Notification com terminalSequence, sem serviço externo · fonte: https://code.claude.com/docs/en/hooks.md (Notification,
// Emit terminal notifications; consultada em 2026-12-27) · escalável: um mapa de tipo para aviso, sem código por tipo ·
// robusto: falha aberta, só sequências da lista da documentação · dinâmico: o tipo vem do payload do Claude Code.

'use strict';

const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const BEL = '\x07';
const AVISOS = {
  permission_prompt: 'Claude Code precisa da sua aprovação',
  idle_prompt: 'Claude Code terminou e aguarda você',
};

function sequencia(tipo) {
  if (typeof tipo !== 'string' || !Object.prototype.hasOwnProperty.call(AVISOS, tipo)) return null;
  return `\x1b]777;notify;Claude Code;${AVISOS[tipo]}\x07${BEL}`;
}

function decidir(entrada) {
  if (!entrada || typeof entrada !== 'object') return null;
  return sequencia(entrada.notification_type);
}

module.exports = { decidir, sequencia, AVISOS };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      process.exit(0); // payload malformado não derruba o turno
    }
    const seq = decidir(entrada);
    if (seq) process.stdout.write(`${JSON.stringify({ terminalSequence: seq })}\n`);
    process.exit(0);
  });
}
