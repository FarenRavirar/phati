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

function lerJson(texto, arquivo) {
  try {
    return JSON.parse(texto);
  } catch (erro) {
    throw new Error(`JSON inválido em ${arquivo}: ${erro.message}`);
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
// a ordem existente é preservada e só entra o que falta; regra nova allow do modelo fica antes das existentes
// e deny/ask novo fica depois, para nenhuma regra restritiva virar mais frouxa. Efeito mais restrito vence
// no mesmo action/resource. Regra legada aninhada é convertida em regra action/resource; valor que não dá
// para converter vira deny (falha fechado) em vez de ser descartado.
function mesclarPermissoes(listaExistente, legado, listaModelo) {
  const chave = (e) => `${e.action}\u0000${e.resource}`;
  const existentes = [];
  const indiceExistente = new Map();
  const adicionarExistente = (entrada) => {
    if (!ehObjeto(entrada)) return;
    const { action, resource, effect } = entrada;
    if (typeof action !== 'string' || typeof resource !== 'string' || typeof effect !== 'string') return;
    const k = chave(entrada);
    const indice = indiceExistente.get(k);
    if (indice === undefined) {
      indiceExistente.set(k, existentes.length);
      existentes.push({ action, resource, effect });
      return;
    }
    const atual = existentes[indice];
    const escolhido = efeitoMaisRestrito(atual, entrada);
    existentes[indice] = { action: atual.action, resource: atual.resource, effect: escolhido.effect };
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
  const novos = new Map();
  const adicionarModelo = (entrada) => {
    if (!ehObjeto(entrada)) return;
    const { action, resource, effect } = entrada;
    if (typeof action !== 'string' || typeof resource !== 'string' || typeof effect !== 'string') return;
    const k = chave(entrada);
    const indice = indiceExistente.get(k);
    if (indice !== undefined) {
      const atual = existentes[indice];
      const escolhido = efeitoMaisRestrito(atual, entrada);
      existentes[indice] = { action: atual.action, resource: atual.resource, effect: escolhido.effect };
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
  const novosAntes = [];
  const novosDepois = [];
  for (const entrada of novos.values()) {
    if (entrada.effect === 'allow') novosAntes.push(entrada);
    else novosDepois.push(entrada);
  }
  return [...novosAntes, ...existentes, ...novosDepois];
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

function separarBlocosToml(texto) {
  const normalizado = texto.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const linhas = normalizado === '' ? [] : normalizado.split('\n');
  const blocos = [];
  let atual = { cabecalho: null, linhas: [] };
  for (const linha of linhas) {
    const m = /^\s*\[([^\]]+)\]\s*$/.exec(linha);
    if (m) {
      blocos.push(atual);
      atual = { cabecalho: m[1].trim(), linhas: [linha] };
    } else {
      atual.linhas.push(linha);
    }
  }
  blocos.push(atual);
  return blocos;
}

function linhasSemFimVazio(linhas) {
  const copia = [...linhas];
  while (copia.length > 0 && copia[copia.length - 1] === '') copia.pop();
  return copia;
}

function mesclarConfigToml(existente, modelo) {
  const blocosModelo = separarBlocosToml(modelo).filter((b) => b.cabecalho && b.cabecalho.startsWith('mcp_servers.'));
  if (blocosModelo.length === 0) throw new Error('modelo de config.toml sem tabelas mcp_servers');
  const nomesModelo = new Set(blocosModelo.map((b) => b.cabecalho));
  const mapaModelo = new Map(blocosModelo.map((b) => [b.cabecalho, b]));

  if (existente === null) {
    return blocosModelo
      .map((b) => `${linhasSemFimVazio(b.linhas).join('\n')}\n`)
      .join('\n');
  }

  const blocos = separarBlocosToml(existente);
  const saida = [];
  const garantirVazia = () => {
    if (saida.length > 0 && saida[saida.length - 1] !== '') saida.push('');
  };
  const adicionar = (linhas) => {
    for (const linha of linhas) saida.push(linha);
  };
  const substituidos = new Set();
  for (const bloco of blocos) {
    if (bloco.cabecalho && nomesModelo.has(bloco.cabecalho)) {
      if (!substituidos.has(bloco.cabecalho)) {
        garantirVazia();
        adicionar(linhasSemFimVazio(mapaModelo.get(bloco.cabecalho).linhas));
        substituidos.add(bloco.cabecalho);
      }
      continue;
    }
    const linhas = linhasSemFimVazio(bloco.linhas);
    if (linhas.length === 0) continue;
    garantirVazia();
    adicionar(linhas);
  }
  for (const bloco of blocosModelo) {
    if (substituidos.has(bloco.cabecalho)) continue;
    garantirVazia();
    adicionar(linhasSemFimVazio(bloco.linhas));
  }
  return `${saida.join('\n').replace(/\n+$/, '')}\n`;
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

function mesclarHooks(existente, modelo) {
  if (existente === null) return modelo;
  const saida = { ...existente };
  const eventos = { ...(ehObjeto(existente.hooks) ? existente.hooks : {}) };
  for (const evento of Object.keys(eventos)) {
    const grupos = Array.isArray(eventos[evento]) ? eventos[evento] : [];
    const alheios = grupos.flatMap(semHooksPhati);
    const doModelo = modelo.hooks && Array.isArray(modelo.hooks[evento]) ? modelo.hooks[evento] : null;
    if (doModelo) {
      eventos[evento] = [...alheios, ...doModelo];
    } else if (alheios.length > 0) {
      eventos[evento] = alheios;
    } else {
      delete eventos[evento];
    }
  }
  for (const [evento, grupos] of Object.entries(modelo.hooks || {})) {
    if (evento in eventos) continue;
    eventos[evento] = grupos;
  }
  saida.hooks = eventos;
  if (typeof existente.description !== 'string' || !existente.description) {
    saida.description = modelo.description;
  }
  return saida;
}

function desejadoDoModelo(tipo, textoModelo, existente, destino) {
  if (tipo === 'texto') return textoModelo;
  if (tipo === 'json') {
    const modelo = lerJson(textoModelo, destino);
    if (existente === null) return `${JSON.stringify(modelo, null, 2)}\n`;
    const atual = lerJson(existente, destino);
    if (!ehObjeto(atual) || !ehObjeto(modelo)) throw new Error(`config JSON deve ser objeto: ${destino}`);
    return `${JSON.stringify(mesclarJson(atual, modelo), null, 2)}\n`;
  }
  if (tipo === 'toml-mcp') return mesclarConfigToml(existente, textoModelo);
  if (tipo === 'hooks') {
    const modelo = lerJson(textoModelo, destino);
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
  } catch (erro) {
    if (erro.code === 'ENOENT') return null;
    throw erro;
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
  } catch (erro) {
    try { fs.rmSync(temporario, { force: true }); } catch { /* nada a limpar */ }
    throw erro;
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
    if (!ehObjeto(item) || typeof item.origem !== 'string' || typeof item.destino !== 'string' || typeof item.tipo !== 'string') {
      throw new Error('entrada inválida no manifesto');
    }
    const origem = path.resolve(raiz, item.origem);
    if (origem !== raiz && !origem.startsWith(`${raiz}${path.sep}`)) throw new Error(`origem fora do repositório: ${item.origem}`);
    const destino = path.resolve(substituir(item.destino, home, raiz));
    if (destino !== home && !destino.startsWith(`${home}${path.sep}`)) throw new Error(`destino fora do HOME: ${destino}`);
    const bruto = fs.readFileSync(origem, 'utf8');
    const textoModelo = substituir(bruto, home, raiz);
    const info = lstatOuNulo(destino);
    const existente = lerExistente(info, destino);
    const desejado = desejadoDoModelo(item.tipo, textoModelo, existente, destino);
    const modoDesejado = 0o644;
    const modoExistente = info ? (info.mode & 0o7777) : null;
    const modoFinal = modoExistente === null ? modoDesejado : (modoExistente & modoDesejado);

    if (existente === desejado && (info === null || (info.mode & 0o7777) === modoFinal)) {
      continue;
    }
    if (existente === desejado && info !== null) {
      // Conteúdo igual: só ajusta modo se o existente estiver mais frouxo que o desejado.
      if (conferir) {
        diferencas += 1;
        relatos.push(`diferente (modo): ${destino}`);
      } else {
        fs.chmodSync(destino, modoFinal);
        gravados += 1;
        relatos.push(`modo ajustado: ${destino}`);
      }
      continue;
    }
    if (conferir) {
      diferencas += 1;
      relatos.push(`diferente: ${destino}`);
      if (existente === null) {
        for (const linha of desejado.replace(/\n$/, '').split('\n')) relatos.push(`+ ${linha}`);
      } else {
        relatos.push(...diffLinhas(existente, desejado).map((linha) => linha));
      }
      continue;
    }
    garantirPasta(path.dirname(destino));
    if (existente !== null) {
      const feito = backupDe(destino, existente, modoExistente);
      backups += 1;
      relatos.push(`backup: ${feito}`);
    }
    escreverAtomico(destino, desejado, modoFinal);
    gravados += 1;
    relatos.push(`gravado: ${destino}`);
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
  } catch (erro) {
    console.error(`instalar-harness: ${erro.message}`);
    process.exitCode = 1;
  }
}
