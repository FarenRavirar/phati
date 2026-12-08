#!/usr/bin/env node
// Regra única do pico comercial asiático da DeepSeek, usada pelo hook
// executor-padrao-gate e pelo wrapper phati-executor-deepseek (via CLI no fim).
//
// Fonte do pico: https://api-docs.deepseek.com/quick_start/pricing (lida em 2026-12-05).
// Feriados: https://www.gov.cn/zhengce/content/202611/content_7085101.htm.
// Configuração única: ../deepseek-horario.json (sobrescrevível por
// PHATI_DEEPSEEK_HORARIO, útil em teste). Ano ausente em `feriados`: vale só
// dia útil/fim de semana, e o dia útil em pico continua pedindo aprovação
// (conservador). Atualizar a lista de feriados no fim de cada ano.
//
// CLI: `node deepseek-horario.js [ISO]` imprime o id da janela e sai 0 quando
// é pico; sem saída e sai 1 fora do pico. O wrapper usa exatamente isso.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PADRAO = path.join(__dirname, '..', 'deepseek-horario.json');

// Espelho mínimo da config, só para o caso de arquivo ausente/ilegível: sem a
// lista de feriados, o dia útil em pico continua pedindo aprovação.
const PADRAO = Object.freeze({
  pico_utc: [[1, 4], [6, 10]],
  dias_uteis: [1, 2, 3, 4, 5],
  feriados: Object.freeze({}),
});

function horaValida(v) {
  return Number.isInteger(v) && v >= 0 && v <= 24;
}

function normalizar(cfg) {
  if (!cfg || typeof cfg !== 'object') return PADRAO;
  const pico = Array.isArray(cfg.pico_utc)
    ? cfg.pico_utc.filter((p) => Array.isArray(p) && p.length === 2
      && horaValida(p[0]) && horaValida(p[1]) && p[0] < p[1])
    : [];
  const dias = Array.isArray(cfg.dias_uteis)
    ? cfg.dias_uteis.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [];
  const feriados = cfg.feriados && typeof cfg.feriados === 'object'
    ? Object.fromEntries(Object.entries(cfg.feriados)
      .filter(([ano, lista]) => /^\d{4}$/.test(ano) && Array.isArray(lista))
      .map(([ano, lista]) => [ano, lista.filter((d) => typeof d === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(d))]))
    : {};
  if (pico.length === 0 || dias.length === 0) return PADRAO;
  return { pico_utc: pico, dias_uteis: dias, feriados };
}

function carregarConfig() {
  const caminho = process.env.PHATI_DEEPSEEK_HORARIO || CONFIG_PADRAO;
  try {
    return normalizar(JSON.parse(fs.readFileSync(caminho, 'utf8')));
  } catch {
    return PADRAO;
  }
}

// `agora` é ISO 8601 injetável (PHATI_AGORA_UTC) para teste. `config` é
// injetável para teste; sem ela, lê a fonte única.
function calcularJanelaPico(agora, config) {
  let quando;
  if (typeof agora === 'string' && agora.trim() !== '') {
    quando = new Date(agora);
    if (Number.isNaN(quando.getTime())) quando = new Date();
  } else {
    quando = new Date();
  }
  const cfg = config || carregarConfig();
  if (!cfg.dias_uteis.includes(quando.getUTCDay())) return null;
  const data = quando.toISOString().slice(0, 10);
  const feriados = cfg.feriados[data.slice(0, 4)];
  if (Array.isArray(feriados) && feriados.includes(data)) return null;
  const hora = quando.getUTCHours();
  for (const [ini, fim] of cfg.pico_utc) {
    if (hora >= ini && hora < fim) {
      const inicio = String(ini).padStart(2, '0');
      return { id: `${data}T${inicio}`, inicio };
    }
  }
  return null;
}

module.exports = { calcularJanelaPico, carregarConfig, CONFIG_PADRAO };

if (require.main === module) {
  const janela = calcularJanelaPico(process.argv[2]);
  if (janela) {
    process.stdout.write(janela.id);
    process.exit(0);
  }
  process.exit(1);
}
