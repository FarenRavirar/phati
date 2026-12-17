'use strict';
// Leitura comum dos passos do workflow do CI: usada pelos testes do job rust e da varredura de segurança.

// Bloco de um passo do workflow: da linha `- name: <nome>` até o próximo item no mesmo recuo ou menos.
function blocoDoPasso(texto, nome) {
  const linhas = texto.split(/\r?\n/);
  const inicio = linhas.findIndex((linha) => linha.trim() === `- name: ${nome}`);
  if (inicio === -1) return null;
  const indentacao = linhas[inicio].match(/^(\s*)/)[1].length;
  let fim = linhas.length;
  for (let i = inicio + 1; i < linhas.length; i += 1) {
    if (linhas[i].trim() === '') continue;
    const recuo = linhas[i].match(/^(\s*)/)[1].length;
    if (recuo <= indentacao) {
      fim = i;
      break;
    }
  }
  return linhas.slice(inicio, fim).join('\n');
}

function condicaoEhFalsa(valor) {
  let expressao = valor.trim().replace(/\s+#.*$/, '').trim();
  expressao = expressao.replace(/^['"]|['"]$/g, '').trim();
  const dentro = /^\$\{\{([\s\S]*)\}\}$/.exec(expressao);
  if (dentro) expressao = dentro[1].trim();
  expressao = expressao.replace(/^\((.*)\)$/, '$1').trim();
  return /^(?:false|0)$/i.test(expressao) || /^!\s*true$/i.test(expressao);
}

function passoDesabilitado(passo) {
  const condicao = /^\s*if:\s*(.+)$/m.exec(passo);
  return Boolean(condicao && condicaoEhFalsa(condicao[1]));
}

function problemasPassosSeguranca(ci) {
  const problemas = [];
  const passos = [
    { nome: 'Licenças, origens e advisories (cargo deny)', comando: 'cargo deny check' },
    { nome: 'Vulnerabilidades (cargo audit)', comando: 'cargo audit' },
  ];
  for (const { nome, comando } of passos) {
    const bloco = blocoDoPasso(ci, nome);
    if (!bloco) {
      problemas.push(`passo ausente: ${nome}`);
      continue;
    }
    const run = new RegExp(`^\\s*run:\\s*${comando.replace(/ /g, '\\s+')}\\s*$`, 'm');
    if (!run.test(bloco)) problemas.push(`passo sem run: ${nome}`);
    if (passoDesabilitado(bloco)) problemas.push(`passo desabilitado por if: ${nome}`);
  }
  return problemas;
}

// Aplica a mutação usada pelos testes: os dois passos de segurança ganham `if: ${{ false }}`.
function mutarPassosSeguranca(texto) {
  return texto
    .replace(
      '      - name: Licenças, origens e advisories (cargo deny)\n        run: cargo deny check',
      '      - name: Licenças, origens e advisories (cargo deny)\n        if: ${{ false }}\n        run: cargo deny check',
    )
    .replace(
      '      - name: Vulnerabilidades (cargo audit)\n        run: cargo audit',
      '      - name: Vulnerabilidades (cargo audit)\n        if: ${{ false }}\n        run: cargo audit',
    );
}

module.exports = {
  blocoDoPasso,
  condicaoEhFalsa,
  passoDesabilitado,
  problemasPassosSeguranca,
  mutarPassosSeguranca,
};
