#!/usr/bin/env node
'use strict';

// Instala em ~/ os modelos versionados do harness (OpenCode DeepSeek/Luna/Gemini e Codex MCPs/hooks).
// Idempotente, com backup antes de alterar arquivo existente; preserva hooks alheios (Orca), chaves
// extras do config.toml/hooks.json e permissão mais restrita (modo do arquivo e permissions do OpenCode).
// --conferir só mostra diferenças, sem gravar nem criar backup.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RAIZ = path.resolve(__dirname, '..');
const MANIFESTO = path.join(RAIZ, 'harness', 'instalar.json');
const MARCADOR_RAIZ = '__PHATI_RAIZ__';
const MARCADOR_HOME = '__PHATI_HOME__';

function substituir(texto, home, raiz) {
  return String(texto)
    .split(MARCADOR_RAIZ).join(raiz)
    .split(MARCADOR_HOME).join(home);
}

function ehObjeto(valor) {
  return valor !== null && typeof valor === 'object' && !Array.isArray(valor);
}

// Quoting POSIX para um argumento de shell (aspas simples, com '\\'' para aspas internas).
function citarShell(texto) {
  return `'${String(texto).replaceAll("'", String.raw`'\''`)}'`;
}

function substituirComandoShell(texto, home, raiz) {
  return String(texto).replace(/(^|\s)([^\s]*__PHATI_(?:RAIZ|HOME)__[^\s]*)/g,
    (_, antes, alvo) => antes + citarShell(substituir(alvo, home, raiz)));
}

// Substitui os marcadores já nos valores interpretados do JSON; JSON.stringify cuida do escape.
// Em comandos de hook, o caminho do script vira um argumento de shell citado.
function substituirValor(valor, home, raiz, citarComando = false, chavePai = '') {
  if (typeof valor === 'string') {
    return citarComando && chavePai === 'command'
      ? substituirComandoShell(valor, home, raiz)
      : substituir(valor, home, raiz);
  }
  if (Array.isArray(valor)) return valor.map((item) => substituirValor(item, home, raiz, citarComando, chavePai));
  if (ehObjeto(valor)) {
    const saida = {};
    for (const [chave, item] of Object.entries(valor)) {
      saida[chave] = substituirValor(item, home, raiz, citarComando, chave);
    }
    return saida;
  }
  return valor;
}

// Conteúdo de string básica TOML (as aspas ficam no modelo); JSON.stringify escapa aspas e barras.
function escaparToml(texto) {
  return JSON.stringify(String(texto)).slice(1, -1);
}

function substituirToml(texto, home, raiz) {
  return String(texto)
    .split(MARCADOR_RAIZ).join(escaparToml(raiz))
    .split(MARCADOR_HOME).join(escaparToml(home));
}

// Substitui o marcador em posição de expressão JavaScript por um literal serializado.
function substituirLiteralJs(texto, home, raiz) {
  return String(texto)
    .split(MARCADOR_RAIZ).join(JSON.stringify(raiz))
    .split(MARCADOR_HOME).join(JSON.stringify(home));
}

function lerJson(texto, arquivo) {
  try {
    return JSON.parse(texto);
  } catch (error_) {
    throw new Error(`JSON inválido em ${arquivo}: ${error_.message}`);
  }
}

const ORDEM_EFEITO = { allow: 1, ask: 2, deny: 3 };
const EFEITOS_VALIDOS = new Set(['allow', 'ask', 'deny']);
// Aliases da forma legada do OpenCode para os nomes de ação que o v2 avalia.
// Sem eles, um deny em `bash`/`write`/`patch`/`task` viraria ação ignorada pelo v2.
const ALIASES_LEGADO = {
  bash: 'shell',
  write: 'edit',
  patch: 'edit',
  task: 'subagent',
};

function efeitoMaisRestrito(a, b) {
  if (!a) return b;
  if (!b) return a;
  return (ORDEM_EFEITO[b.effect] || 0) > (ORDEM_EFEITO[a.effect] || 0) ? b : a;
}

// Junta permissions (array), a forma legada `permission` ({ "*": "allow" } ou `{ bash: { "git commit*": "deny" } }`)
// e o modelo sem trocar efeito mais restrito por mais frouxo. No OpenCode vale a última regra que casa:
// duplicatas da mesma action/resource viram uma entrada na posição da última ocorrência, com o efeito mais
// restrito entre elas (nunca na primeira posição, para não passar por cima de regra intermediária); só entra
// o que falta, com regra nova allow do modelo antes das existentes e deny/ask novo depois. Quando o modelo traz
// o mesmo action/resource, o efeito mais restrito é aplicado na entrada existente, sem mudar a ordem.
// Regra legada aninhada é convertida em regra action/resource; valor que não dá para converter vira deny
// (falha fechado) em vez de ser descartado.
function mesclarPermissoes(listaExistente, legado, listaModelo) {
  const chave = (e) => `${e.action}\u0000${e.resource}`;
  const brutos = [];
  const adicionarExistente = (entrada) => {
    if (!ehObjeto(entrada)) return;
    const { action, resource, effect } = entrada;
    if (typeof action !== 'string' || typeof resource !== 'string' || typeof effect !== 'string') return;
    brutos.push({ action, resource, effect });
  };
  const adicionarLegado = (action, valor) => {
    const acao = ALIASES_LEGADO[action] || action;
    if (typeof valor === 'string') {
      adicionarExistente({ action: acao, resource: '*', effect: EFEITOS_VALIDOS.has(valor) ? valor : 'deny' });
      return;
    }
    if (ehObjeto(valor)) {
      const entradas = Object.entries(valor);
      if (entradas.length === 0) {
        adicionarExistente({ action: acao, resource: '*', effect: 'deny' });
        return;
      }
      for (const [resource, effect] of entradas) {
        const recurso = resource || '*';
        const efeito = typeof effect === 'string' && EFEITOS_VALIDOS.has(effect) ? effect : 'deny';
        adicionarExistente({ action: acao, resource: recurso, effect: efeito });
      }
      return;
    }
    adicionarExistente({ action: acao, resource: '*', effect: 'deny' });
  };
  if (Array.isArray(listaExistente)) {
    for (const entrada of listaExistente) adicionarExistente(entrada);
  }
  if (typeof legado === 'string') {
    adicionarLegado('*', legado);
  } else if (ehObjeto(legado)) {
    for (const [action, valor] of Object.entries(legado)) {
      adicionarLegado(action, valor);
    }
  }
  const ultimaPorChave = new Map();
  const efeitoPorChave = new Map();
  for (let i = 0; i < brutos.length; i += 1) {
    const k = chave(brutos[i]);
    ultimaPorChave.set(k, i);
    const atual = efeitoPorChave.get(k);
    efeitoPorChave.set(k, atual ? efeitoMaisRestrito(atual, brutos[i]) : brutos[i]);
  }
  const existentes = [];
  const indicesExistentes = new Map();
  for (let i = 0; i < brutos.length; i += 1) {
    const k = chave(brutos[i]);
    if (ultimaPorChave.get(k) !== i) continue;
    const entrada = brutos[i];
    indicesExistentes.set(k, existentes.length);
    existentes.push({ action: entrada.action, resource: entrada.resource, effect: efeitoPorChave.get(k).effect });
  }
  const novos = new Map();
  const ordemModelo = [];
  const modeloRestringe = new Set();
  const adicionarModelo = (entrada) => {
    if (!ehObjeto(entrada)) return;
    const { action, resource, effect } = entrada;
    if (typeof action !== 'string' || typeof resource !== 'string' || typeof effect !== 'string') return;
    const k = chave(entrada);
    if (!ordemModelo.includes(k)) ordemModelo.push(k);
    const indice = indicesExistentes.get(k);
    if (indice !== undefined) {
      const atual = existentes[indice];
      const escolhido = efeitoMaisRestrito(atual, entrada);
      existentes[indice] = { action: atual.action, resource: atual.resource, effect: escolhido.effect };
      if (effect === 'deny' || effect === 'ask') modeloRestringe.add(k);
      return;
    }
    const pendente = novos.get(k);
    if (pendente) {
      const escolhido = efeitoMaisRestrito(pendente, entrada);
      pendente.effect = escolhido.effect;
      return;
    }
    novos.set(k, { action, resource, effect });
  };
  if (Array.isArray(listaModelo)) {
    for (const entrada of listaModelo) adicionarModelo(entrada);
  }
  // A restrição do modelo em regra já existente só vai para o fim quando alguma regra posterior mais
  // frouxa pode anulá-la (o OpenCode usa a última regra que casa).
  const acoesColidem = (a, b) => a === b || a === '*' || b === '*';
  const recursosColidem = (a, b) => a === b || a === '*' || b === '*' || a.includes('*') || b.includes('*');
  const movidas = new Map();
  for (const k of modeloRestringe) {
    const indice = indicesExistentes.get(k);
    if (indice === undefined) continue;
    const atual = existentes[indice];
    const peso = ORDEM_EFEITO[atual.effect] || 0;
    const anulada = existentes.some((outra, j) => j > indice
      && (ORDEM_EFEITO[outra.effect] || 0) < peso
      && acoesColidem(atual.action, outra.action)
      && recursosColidem(atual.resource, outra.resource));
    if (anulada) movidas.set(k, atual);
  }
  const existentesFinais = existentes.filter((entrada) => !movidas.has(chave(entrada)));
  const novosAntes = [];
  const restricoesFinais = [];
  const incluidas = new Set();
  for (const k of ordemModelo) {
    if (incluidas.has(k)) continue;
    if (movidas.has(k)) {
      restricoesFinais.push(movidas.get(k));
      incluidas.add(k);
    } else if (novos.has(k)) {
      const entrada = novos.get(k);
      if (entrada.effect === 'allow') novosAntes.push(entrada);
      else restricoesFinais.push(entrada);
      incluidas.add(k);
    }
  }
  return [...novosAntes, ...existentesFinais, ...restricoesFinais];
}

function mesclarJson(existente, modelo) {
  const saida = { ...existente };
  for (const [chave, valor] of Object.entries(modelo)) {
    if (chave === 'permissions') {
      saida.permissions = mesclarPermissoes(existente?.permissions, existente?.permission, Array.isArray(valor) ? valor : []);
      delete saida.permission;
      continue;
    }
    if (chave === 'permission' && 'permissions' in modelo) continue;
    if (ehObjeto(valor) && ehObjeto(existente?.[chave])) {
      saida[chave] = mesclarJson(existente[chave], valor);
    } else {
      saida[chave] = valor;
    }
  }
  return saida;
}

function tirarQuebrasFinais(texto) {
  let fim = texto.length;
  while (fim > 0 && texto[fim - 1] === '\n') fim -= 1;
  return texto.slice(0, fim);
}

const RE_CHAVE_TOML = /^(\s*)((?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*)\s*=/;

const ESCAPES_TOML = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

// Miolo de string básica TOML com os escapes da especificação (\uXXXX, \UXXXXXXXX, \b \t \n \f \r \" \\).
// Recusa outro escape (\/, \q), controle cru e code point fora de escalar; null se inválido.
function decodificarBasicaToml(miolo) {
  if (/[\u0000-\u0008\u000A-\u001F\u007F]/.test(miolo)) return null;
  const escapes = /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([btnfr"\\]))/g;
  if (miolo.replace(escapes, '').includes('\\')) return null;
  let valido = true;
  const saida = miolo.replace(escapes, (_, u, U, simples) => {
    if (simples) return ESCAPES_TOML[simples];
    const cp = Number.parseInt(u ?? U, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) valido = false;
    return valido ? String.fromCodePoint(cp) : '';
  });
  return valido ? saida : null;
}

// Lê uma chave TOML (segmentos separados por ponto, com aspas simples/duplas) a partir de `inicio`.
// Colchetes e pontos dentro de nome entre aspas fazem parte do segmento, não são delimitadores.
function lerChaveToml(texto, inicio) {
  const partes = [];
  let i = inicio;
  const pularEspaco = () => { while (i < texto.length && /[ \t]/.test(texto[i])) i += 1; };
  for (;;) {
    pularEspaco();
    if (i >= texto.length) return null;
    const c = texto[i];
    let segmento;
    if (c === '"') {
      let fim = i + 1;
      let bruto = '"';
      let fechou = false;
      while (fim < texto.length) {
        const d = texto[fim];
        if (d === '\\') {
          if (fim + 1 >= texto.length) return null;
          bruto += d + texto[fim + 1];
          fim += 2;
          continue;
        }
        bruto += d;
        fim += 1;
        if (d === '"') { fechou = true; break; }
      }
      if (!fechou) return null;
      segmento = decodificarBasicaToml(bruto.slice(1, -1));
      if (segmento === null) return null;
      i = fim;
    } else if (c === "'") {
      const fim = texto.indexOf("'", i + 1);
      if (fim === -1) return null;
      segmento = texto.slice(i + 1, fim);
      i = fim + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(texto.slice(i));
      if (!m) return null;
      segmento = m[0];
      i += segmento.length;
    }
    partes.push(segmento);
    pularEspaco();
    if (texto[i] === '.') { i += 1; continue; }
    return { segmentos: partes, fim: i };
  }
}

// Cabeçalho de tabela TOML (`[a]`, `[[a]]`), com comentário opcional no fim; null se não for cabeçalho válido.
function lerCabecalhoToml(linha) {
  let i = 0;
  while (i < linha.length && /[ \t]/.test(linha[i])) i += 1;
  if (linha[i] !== '[') return null;
  const cabecalhoArray = linha[i + 1] === '[';
  const chave = lerChaveToml(linha, i + (cabecalhoArray ? 2 : 1));
  if (!chave) return null;
  i = chave.fim;
  if (cabecalhoArray) {
    if (linha[i] !== ']' || linha[i + 1] !== ']') return null;
    i += 2;
  } else {
    if (linha[i] !== ']') return null;
    i += 1;
  }
  while (i < linha.length && /[ \t]/.test(linha[i])) i += 1;
  if (i < linha.length && linha[i] !== '#') return null;
  return { segmentos: chave.segmentos, cabecalhoArray };
}

// Identidade da chave: segmentos já decodificados (escapes \U e aspas), sem juntar por ponto, para que
// `"a.b"` (chave única) e `a.b` (caminho aninhado) não virem a mesma chave. Chave inválida vira null.
function segmentosDaChaveToml(bruta) {
  const lida = lerChaveToml(bruta, 0);
  return lida ? lida.segmentos : null;
}

// Consome o valor completo de uma chave (escalar, array, tabela inline ou string multilinha),
// atravessando linhas até fechar; qualquer valor incompleto ou sobra inválida falha fechado.
function consumirValorToml(linhas, inicioLinha, colInicial, arquivo) {
  let li = inicioLinha;
  let col = colInicial;
  let estado = null;
  const pilha = [];
  let viuValor = false;
  let valorCompleto = false;
  const erro = (mensagem) => {
    throw new Error(`TOML inválido em ${arquivo}: ${mensagem}`);
  };
  while (li < linhas.length) {
    const linha = linhas[li];
    while (col < linha.length) {
      const c = linha[col];
      if (estado === 'basica') {
        if (c === '\\') { col += 2; continue; }
        if (c === '"') {
          estado = null;
          col += 1;
          if (pilha.length === 0) valorCompleto = true;
          continue;
        }
        col += 1;
        continue;
      }
      if (estado === 'literal') {
        if (c === "'") {
          estado = null;
          col += 1;
          if (pilha.length === 0) valorCompleto = true;
          continue;
        }
        col += 1;
        continue;
      }
      if (estado === 'multibasica') {
        if (c === '\\') { col += 2; continue; }
        if (linha.startsWith('"""', col)) {
          let fim = col + 3;
          while (linha[fim] === '"') fim += 1;
          estado = null;
          col = fim;
          if (pilha.length === 0) valorCompleto = true;
          continue;
        }
        col += 1;
        continue;
      }
      if (estado === 'multiliteral') {
        if (linha.startsWith("'''", col)) {
          let fim = col + 3;
          while (linha[fim] === "'") fim += 1;
          estado = null;
          col = fim;
          if (pilha.length === 0) valorCompleto = true;
          continue;
        }
        col += 1;
        continue;
      }
      if (c === '#') {
        if (!viuValor && pilha.length === 0) erro(`valor ausente em ${linha.trim()}`);
        break;
      }
      if (/\s/.test(c)) {
        col += 1;
        continue;
      }
      if (valorCompleto) erro(`conteúdo após o valor: ${linha.trim()}`);
      if (c === '"') {
        if (linha.startsWith('"""', col)) {
          estado = 'multibasica';
          col += 3;
        } else {
          estado = 'basica';
          col += 1;
        }
        viuValor = true;
        continue;
      }
      if (c === "'") {
        if (linha.startsWith("'''", col)) {
          estado = 'multiliteral';
          col += 3;
        } else {
          estado = 'literal';
          col += 1;
        }
        viuValor = true;
        continue;
      }
      if (c === '[' || c === '{') {
        pilha.push(c);
        viuValor = true;
        col += 1;
        continue;
      }
      if (c === ']' || c === '}') {
        const esperado = c === ']' ? '[' : '{';
        if (pilha.at(-1) !== esperado) erro(`fechamento sem abertura: ${linha.trim()}`);
        pilha.pop();
        viuValor = true;
        col += 1;
        if (pilha.length === 0) valorCompleto = true;
        continue;
      }
      viuValor = true;
      col += 1;
    }
    if (estado === 'basica' || estado === 'literal') {
      erro(`string sem fechamento: ${linha.trim()}`);
    }
    if (estado === 'multibasica' || estado === 'multiliteral' || pilha.length > 0) {
      if (li + 1 >= linhas.length) {
        const motivo = estado ? 'string multilinha sem fechamento' : 'valor sem fechamento';
        erro(`${motivo}: ${linhas[inicioLinha].trim()}`);
      }
      li += 1;
      col = 0;
      continue;
    }
    if (!viuValor) erro(`valor ausente: ${linha.trim()}`);
    return li - inicioLinha + 1;
  }
  erro(`valor incompleto: ${linhas[inicioLinha].trim()}`);
}

// Cada chave entra como unidade com todas as suas linhas de valor; linha solta fora de chave falha fechado.
function analisarBlocosToml(texto, arquivo = 'config.toml') {
  const normalizado = tirarQuebrasFinais(String(texto).replaceAll('\r\n', '\n'));
  const linhas = normalizado === '' ? [] : normalizado.split('\n');
  const blocos = [];
  let atual = { cabecalho: null, cabecalhoId: null, cabecalhoArray: false, linhas: [], entradas: [] };
  const adicionarEntrada = (chave, linhasEntrada, segmentos = null) => {
    atual.entradas.push({ chave, segmentos, linhas: linhasEntrada });
    atual.linhas.push(...linhasEntrada);
  };
  let i = 0;
  while (i < linhas.length) {
    const linha = linhas[i];
    if (/^\s*\[/.test(linha)) {
      const cabecalho = lerCabecalhoToml(linha);
      if (!cabecalho) throw new Error(`TOML inválido em ${arquivo}: ${linha.trim()}`);
      blocos.push(atual);
      atual = {
        cabecalho: cabecalho.segmentos,
        cabecalhoId: JSON.stringify(cabecalho.segmentos),
        cabecalhoArray: cabecalho.cabecalhoArray,
        linhas: [linha],
        entradas: [],
      };
      i += 1;
      continue;
    }
    if (/^\s*(?:#.*)?$/.test(linha)) {
      adicionarEntrada(null, [linha]);
      i += 1;
      continue;
    }
    const m = RE_CHAVE_TOML.exec(linha);
    const segmentos = m ? segmentosDaChaveToml(m[2]) : null;
    if (!segmentos) throw new Error(`TOML inválido em ${arquivo}: ${linha.trim()}`);
    const quantidade = consumirValorToml(linhas, i, m[0].length, arquivo);
    adicionarEntrada(JSON.stringify(segmentos), linhas.slice(i, i + quantidade), segmentos);
    i += quantidade;
  }
  blocos.push(atual);
  return blocos;
}

function separarBlocosToml(texto, arquivo = 'config.toml') {
  return analisarBlocosToml(texto, arquivo);
}

function linhasSemFimVazio(linhas) {
  const copia = [...linhas];
  while (copia.length > 0 && copia.at(-1) === '') copia.pop();
  return copia;
}

// Mantém as chaves locais da tabela existente (enabled, tool_timeout_sec...) e substitui só as do modelo.
function mesclarBlocoToml(blocoExistente, blocoModelo) {
  const chavesModelo = new Set(
    blocoModelo.entradas.map((entrada) => entrada.chave).filter(Boolean),
  );
  const entradasExistentes = [...blocoExistente.entradas];
  while (
    entradasExistentes.length > 0
    && entradasExistentes.at(-1).chave === null
    && entradasExistentes.at(-1).linhas.every((linha) => linha === '')
  ) {
    entradasExistentes.pop();
  }
  const corpo = [];
  for (const entrada of entradasExistentes) {
    if (entrada.chave === null || !chavesModelo.has(entrada.chave)) corpo.push(...entrada.linhas);
  }
  for (const entrada of blocoModelo.entradas) {
    if (entrada.chave !== null && chavesModelo.has(entrada.chave)) corpo.push(...entrada.linhas);
  }
  return [blocoExistente.linhas[0], ...corpo];
}

// `sub` é subtabela estrita de `pai` (começa com pai e é mais longa).
function ehSubtabela(pai, sub) {
  return sub.length > pai.length && pai.every((segmento, i) => sub[i] === segmento);
}

function validarToml(texto, arquivo = 'config.toml') {
  const blocos = analisarBlocosToml(texto, arquivo);
  const tabelas = new Map();
  const caminhosSimples = blocos.filter((b) => b.cabecalho !== null && !b.cabecalhoArray).map((b) => b.cabecalho);
  const tabelasSimples = new Set(caminhosSimples.map((c) => JSON.stringify(c)));
  for (const bloco of blocos) {
    if (bloco.cabecalho !== null && !bloco.cabecalhoArray) {
      if (tabelas.has(bloco.cabecalhoId)) {
        throw new Error(`TOML inválido em ${arquivo}: tabela duplicada ${bloco.cabecalho.join('.')}`);
      }
      tabelas.set(bloco.cabecalhoId, bloco.cabecalho);
    }
    // Cada elemento de [[x]] tem as próprias subtabelas: [x.y] pode voltar depois de outro [[x]].
    if (bloco.cabecalho !== null && bloco.cabecalhoArray) {
      for (const [id, segmentos] of tabelas) {
        if (ehSubtabela(bloco.cabecalho, segmentos)) tabelas.delete(id);
      }
    }
    const base = bloco.cabecalho || [];
    const chaves = new Set();
    for (const entrada of bloco.entradas) {
      if (entrada.chave === null) continue;
      if (chaves.has(entrada.chave)) throw new Error(`TOML inválido em ${arquivo}: chave duplicada ${entrada.segmentos.join('.')}`);
      chaves.add(entrada.chave);
      // Chave com caminho (`x.y = ...` ou `x = { ... }`) que coincide com uma tabela do arquivo redefine essa tabela.
      const completo = [...base, ...entrada.segmentos];
      for (let n = base.length + 1; n <= completo.length; n += 1) {
        if (tabelasSimples.has(JSON.stringify(completo.slice(0, n)))) {
          throw new Error(`TOML inválido em ${arquivo}: ${completo.slice(0, n).join('.')} é chave e também tabela`);
        }
      }
      // Valor inline ou escalar não pode ser estendido por [x.y] depois (ex.: `x = { ... }` e `[x.y]`).
      const estendida = caminhosSimples.find((caminho) => ehSubtabela(completo, caminho));
      if (estendida) throw new Error(`TOML inválido em ${arquivo}: ${completo.join('.')} é chave e tem tabela ${estendida.join('.')}`);
    }
  }
  return texto;
}

function mesclarConfigToml(existente, modelo, arquivo = 'config.toml') {
  const blocosModelo = separarBlocosToml(modelo, arquivo).filter((b) => b.cabecalho
    && !b.cabecalhoArray && b.cabecalho.length > 1 && b.cabecalho[0] === 'mcp_servers');
  if (blocosModelo.length === 0) throw new Error('modelo de config.toml sem tabelas mcp_servers');
  const nomesModelo = new Set(blocosModelo.map((b) => b.cabecalhoId));
  const mapaModelo = new Map(blocosModelo.map((b) => [b.cabecalhoId, b]));

  if (existente === null) {
    const soModelo = blocosModelo
      .map((b) => `${linhasSemFimVazio(b.linhas).join('\n')}\n`)
      .join('\n');
    return validarToml(soModelo, arquivo);
  }

  const blocos = separarBlocosToml(existente, arquivo);
  // [[x]] com tabela do modelo sob x (ou igual a ela) faz a tabela gerada cair dentro da lista: recusa antes de gravar.
  for (const bloco of blocos) {
    if (!bloco.cabecalhoArray) continue;
    const colide = blocosModelo.some((m) => m.cabecalho.length >= bloco.cabecalho.length
      && JSON.stringify(m.cabecalho.slice(0, bloco.cabecalho.length)) === bloco.cabecalhoId);
    if (colide) throw new Error(`TOML inválido em ${arquivo}: ${bloco.cabecalho.join('.')} é lista de tabelas ([[...]]) e também tabela do modelo`);
  }
  const saida = [];
  const garantirVazia = () => {
    if (saida.length > 0 && saida.at(-1) !== '') saida.push('');
  };
  const adicionar = (linhas) => {
    for (const linha of linhas) saida.push(linha);
  };
  const substituidos = new Set();
  for (const bloco of blocos) {
    if (bloco.cabecalhoId && !bloco.cabecalhoArray && nomesModelo.has(bloco.cabecalhoId)) {
      if (!substituidos.has(bloco.cabecalhoId)) {
        garantirVazia();
        adicionar(linhasSemFimVazio(mesclarBlocoToml(bloco, mapaModelo.get(bloco.cabecalhoId))));
        substituidos.add(bloco.cabecalhoId);
      }
      continue;
    }
    const linhas = linhasSemFimVazio(bloco.linhas);
    if (linhas.length === 0) continue;
    garantirVazia();
    adicionar(linhas);
  }
  for (const bloco of blocosModelo) {
    if (substituidos.has(bloco.cabecalhoId)) continue;
    garantirVazia();
    adicionar(linhasSemFimVazio(bloco.linhas));
  }
  const resultado = `${tirarQuebrasFinais(saida.join('\n'))}\n`;
  return validarToml(resultado, arquivo);
}

function ehHookPhati(hook) {
  return ehObjeto(hook) && typeof hook.command === 'string'
    && /\.claude\/hooks\/codex-(?:userpromptsubmit|pretooluse|posttooluse|stop)\.js/.test(hook.command);
}

function semHooksPhati(grupo) {
  if (!ehObjeto(grupo) || !Array.isArray(grupo.hooks)) return [grupo];
  const restantes = grupo.hooks.filter((hook) => !ehHookPhati(hook));
  if (restantes.length === grupo.hooks.length) return [grupo];
  if (restantes.length === 0) return [];
  return [{ ...grupo, hooks: restantes }];
}

function gruposDoEvento(eventos, evento) {
  return Array.isArray(eventos?.[evento]) ? eventos[evento] : [];
}

function fundirEventoHooks(alheios, doModelo) {
  if (doModelo) return [...alheios, ...doModelo];
  return alheios.length > 0 ? alheios : null;
}

function mesclarHooks(existente, modelo) {
  if (existente === null) return modelo;
  const eventos = { ...(ehObjeto(existente.hooks) ? existente.hooks : {}) };
  for (const evento of Object.keys(eventos)) {
    const alheios = gruposDoEvento(eventos, evento).flatMap(semHooksPhati);
    const doModelo = Array.isArray(modelo?.hooks?.[evento]) ? modelo.hooks[evento] : null;
    const resultado = fundirEventoHooks(alheios, doModelo);
    if (resultado === null) delete eventos[evento];
    else eventos[evento] = resultado;
  }
  for (const [evento, grupos] of Object.entries(modelo?.hooks || {})) {
    if (!(evento in eventos)) eventos[evento] = grupos;
  }
  const saida = { ...existente, hooks: eventos };
  if (typeof existente.description !== 'string' || !existente.description) {
    saida.description = modelo.description;
  }
  return saida;
}

function desejadoDoModelo(tipo, textoModelo, existente, destino, home, raiz) {
  if (tipo === 'texto') return substituirLiteralJs(textoModelo, home, raiz);
  if (tipo === 'json') {
    const modelo = substituirValor(lerJson(textoModelo, destino), home, raiz);
    if (existente === null) return `${JSON.stringify(modelo, null, 2)}\n`;
    const atual = lerJson(existente, destino);
    if (!ehObjeto(atual) || !ehObjeto(modelo)) throw new Error(`config JSON deve ser objeto: ${destino}`);
    return `${JSON.stringify(mesclarJson(atual, modelo), null, 2)}\n`;
  }
  if (tipo === 'toml-mcp') return mesclarConfigToml(existente, substituirToml(textoModelo, home, raiz), destino);
  if (tipo === 'hooks') {
    const modelo = substituirValor(lerJson(textoModelo, destino), home, raiz, true);
    if (existente === null) return `${JSON.stringify(modelo, null, 2)}\n`;
    const atual = lerJson(existente, destino);
    if (!ehObjeto(atual)) throw new Error(`hooks.json deve ser objeto: ${destino}`);
    return `${JSON.stringify(mesclarHooks(atual, modelo), null, 2)}\n`;
  }
  throw new Error(`tipo desconhecido no manifesto: ${tipo}`);
}

function lstatOuNulo(arquivo) {
  try {
    return fs.lstatSync(arquivo);
  } catch (error_) {
    if (error_.code === 'ENOENT') return null;
    throw error_;
  }
}

function ancestralExistente(caminho) {
  let atual = caminho;
  while (!fs.existsSync(atual)) {
    const pai = path.dirname(atual);
    if (pai === atual) break;
    atual = pai;
  }
  return atual;
}

// Resolve HOME e o ancestral existente do destino: symlink intermediário para fora do HOME é recusado;
// link que continua dentro da raiz permitida é preservado.
function validarContencaoFisica(destino, home) {
  if (!fs.existsSync(home)) return;
  const homeReal = fs.realpathSync(home);
  const ancestral = ancestralExistente(path.dirname(destino));
  const real = fs.realpathSync(ancestral);
  if (real !== homeReal && !real.startsWith(`${homeReal}${path.sep}`)) {
    throw new Error(`destino fisicamente fora do HOME: ${destino}`);
  }
}

function lerExistente(info, destino) {
  if (!info) return null;
  if (info.isSymbolicLink()) throw new Error(`symlink recusado: ${destino}`);
  if (!info.isFile()) throw new Error(`destino não é arquivo comum: ${destino}`);
  return fs.readFileSync(destino, 'utf8');
}

function garantirPasta(pasta) {
  const faltam = [];
  let atual = pasta;
  while (!fs.existsSync(atual)) {
    faltam.push(atual);
    const pai = path.dirname(atual);
    if (pai === atual) break;
    atual = pai;
  }
  for (const dir of faltam.reverse()) fs.mkdirSync(dir, { mode: 0o755 });
}

function backupDe(destino, conteudo, modo) {
  const base = `${destino}.bak-harness-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
  let arquivo = base;
  let n = 1;
  while (fs.existsSync(arquivo)) {
    arquivo = `${base}-${n}`;
    n += 1;
  }
  fs.writeFileSync(arquivo, conteudo, { mode: modo });
  fs.chmodSync(arquivo, modo);
  return arquivo;
}

function escreverAtomico(destino, conteudo, modo) {
  const temporario = `${destino}.tmp-harness-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temporario, conteudo, { mode: modo });
    fs.chmodSync(temporario, modo);
    fs.renameSync(temporario, destino);
    fs.chmodSync(destino, modo);
  } catch (error_) {
    try { fs.rmSync(temporario, { force: true }); } catch { /* nada a limpar */ }
    throw error_;
  }
}

function diffLinhas(antigo, novo) {
  const a = antigo.split('\n');
  const b = novo.split('\n');
  const n = a.length;
  const m = b.length;
  const tabela = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      tabela[i][j] = a[i] === b[j] ? tabela[i + 1][j + 1] + 1 : Math.max(tabela[i + 1][j], tabela[i][j + 1]);
    }
  }
  const linhas = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (tabela[i + 1][j] >= tabela[i][j + 1]) {
      linhas.push(`- ${a[i]}`);
      i += 1;
    } else {
      linhas.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  while (i < n) linhas.push(`- ${a[i++]}`);
  while (j < m) linhas.push(`+ ${b[j++]}`);
  return linhas;
}

function carregarManifesto() {
  const dados = lerJson(fs.readFileSync(MANIFESTO, 'utf8'), MANIFESTO);
  if (!ehObjeto(dados) || !Array.isArray(dados.modelos)) throw new Error('manifesto sem lista modelos');
  return dados.modelos;
}

function validarItem(item) {
  if (!ehObjeto(item) || typeof item.origem !== 'string' || typeof item.destino !== 'string' || typeof item.tipo !== 'string') {
    throw new Error('entrada inválida no manifesto');
  }
}

function resolverCaminhos(item, raiz, home) {
  const origem = path.resolve(raiz, item.origem);
  if (origem !== raiz && !origem.startsWith(`${raiz}${path.sep}`)) throw new Error(`origem fora do repositório: ${item.origem}`);
  const destino = path.resolve(substituir(item.destino, home, raiz));
  if (destino !== home && !destino.startsWith(`${home}${path.sep}`)) throw new Error(`destino fora do HOME: ${destino}`);
  return { origem, destino };
}

function planejarItem(item, raiz, home) {
  validarItem(item);
  const { origem, destino } = resolverCaminhos(item, raiz, home);
  const bruto = fs.readFileSync(origem, 'utf8');
  const info = lstatOuNulo(destino);
  validarContencaoFisica(destino, home);
  const existente = lerExistente(info, destino);
  const desejado = desejadoDoModelo(item.tipo, bruto, existente, destino, home, raiz);
  const modoExistente = info ? (info.mode & 0o7777) : null;
  const modoFinal = modoExistente === null ? 0o644 : (modoExistente & 0o644);
  if (existente === desejado) {
    // Conteúdo igual: só ajusta modo se o existente estiver mais frouxo que o desejado.
    if (info !== null && (info.mode & 0o7777) !== modoFinal) return { tipoAcao: 'modo', destino, modoFinal };
    return { tipoAcao: 'nada' };
  }
  return { tipoAcao: 'gravar', destino, existente, desejado, modoExistente, modoFinal };
}

function executarAlteracao(plano) {
  if (plano.tipoAcao === 'nada') return null;
  if (plano.tipoAcao === 'modo') {
    fs.chmodSync(plano.destino, plano.modoFinal);
    return { backups: 0, relatos: [`modo ajustado: ${plano.destino}`] };
  }
  garantirPasta(path.dirname(plano.destino));
  const relatos = [];
  let backups = 0;
  if (plano.existente !== null) {
    const feito = backupDe(plano.destino, plano.existente, plano.modoExistente);
    backups = 1;
    relatos.push(`backup: ${feito}`);
  }
  escreverAtomico(plano.destino, plano.desejado, plano.modoFinal);
  relatos.push(`gravado: ${plano.destino}`);
  return { backups, relatos };
}

function relatoConferir(plano) {
  if (plano.tipoAcao === 'nada') return null;
  if (plano.tipoAcao === 'modo') return [`diferente (modo): ${plano.destino}`];
  const relatos = [`diferente: ${plano.destino}`];
  if (plano.existente === null) {
    for (const linha of plano.desejado.replace(/\n$/, '').split('\n')) relatos.push(`+ ${linha}`);
  } else {
    relatos.push(...diffLinhas(plano.existente, plano.desejado).map((linha) => linha));
  }
  return relatos;
}

function principal(argv = process.argv.slice(2), ambiente = process.env) {
  let conferir = false;
  for (const arg of argv) {
    if (arg === '--conferir') conferir = true;
    else throw new Error(`argumento desconhecido: ${arg}`);
  }
  const home = path.resolve(ambiente.HOME || os.homedir());
  const raiz = RAIZ;
  const modelos = carregarManifesto();
  const relatos = [];
  let diferencas = 0;
  let gravados = 0;
  let backups = 0;

  for (const item of modelos) {
    const plano = planejarItem(item, raiz, home);
    if (conferir) {
      const diferencaRelatos = relatoConferir(plano);
      if (diferencaRelatos) {
        diferencas += 1;
        relatos.push(...diferencaRelatos);
      }
      continue;
    }
    const feito = executarAlteracao(plano);
    if (!feito) continue;
    gravados += 1;
    backups += feito.backups;
    relatos.push(...feito.relatos);
  }

  for (const linha of relatos) console.log(linha);
  if (conferir) {
    if (diferencas === 0) console.log('harness: sem diferenças');
    return diferencas === 0 ? 0 : 1;
  }
  if (gravados === 0) console.log('harness: sem mudanças');
  return 0;
}

module.exports = {
  MARCADOR_RAIZ,
  MARCADOR_HOME,
  substituir,
  mesclarPermissoes,
  mesclarJson,
  mesclarConfigToml,
  mesclarHooks,
  diffLinhas,
  principal,
};

if (require.main === module) {
  try {
    process.exitCode = principal();
  } catch (error_) {
    console.error(`instalar-harness: ${error_.message}`);
    process.exitCode = 1;
  }
}
