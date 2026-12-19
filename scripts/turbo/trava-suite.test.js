// Testes da trava da suíte completa (scripts/turbo/trava-suite.js) e da barreira que garante que todo ponto de entrada
// de suíte passa por ela. Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidir, executar, ehAlvo } = require('./trava-suite');

const RAIZ = path.resolve(__dirname, '..', '..');
const TRAVA = path.join(__dirname, 'trava-suite.js');
const SEM_VARIAVEIS = { PATH: process.env.PATH };

// --- decisão ---

test('sem CI, sem alvo e sem liberação: suíte completa é negada com o comando por arquivo', () => {
  const r = decidir([], { ...SEM_VARIAVEIS });
  assert.equal(r.liberada, false);
  assert.match(r.mensagem, /npm run testes:python -- -- <caminho>/);
  assert.match(r.mensagem, /npm run testes:node -- --filter=<pacote>/);
  assert.match(r.mensagem, /PHATI_SUITE_LOCAL=mantenedor/);
});

test('CI definido libera a suíte completa', () => {
  assert.equal(decidir([], { CI: 'true' }).liberada, true);
});

test('CI vazio não libera', () => {
  assert.equal(decidir([], { CI: '' }).liberada, false);
});

test('liberação do mantenedor pela variável libera; outro valor não', () => {
  assert.equal(decidir([], { PHATI_SUITE_LOCAL: 'mantenedor' }).liberada, true);
  assert.equal(decidir([], { PHATI_SUITE_LOCAL: 'sim' }).liberada, false);
});

test('alvo repassado pelo turbo (PHATI_SUITE_ALVO) libera', () => {
  assert.equal(decidir([], { PHATI_SUITE_ALVO: 'a/test_x.py' }).liberada, true);
});

test('arquivo de teste, pasta ou filtro são alvo; ponto e flag sozinha não', () => {
  assert.equal(decidir(['servidor/projeto/testes/test_x.py'], {}).liberada, true);
  assert.equal(decidir(['test_x.py'], {}).liberada, true);
  assert.equal(decidir(['--filter=@phati/scripts'], {}).liberada, true);
  assert.equal(decidir(['--grep', 'x'], {}).liberada, true);
  assert.equal(decidir(['--grep=x'], {}).liberada, true);
  assert.equal(decidir(['--verbose'], {}).liberada, false);
  assert.equal(decidir(['.'], {}).liberada, false);
  assert.equal(decidir(['./'], {}).liberada, false);
  assert.equal(decidir(['--'], {}).liberada, false);
  assert.equal(decidir(['-v'], {}).liberada, false);
});

test('ehAlvo: valor hostil ou não texto não vira alvo', () => {
  assert.equal(ehAlvo(undefined), false);
  assert.equal(ehAlvo(42), false);
  assert.equal(ehAlvo(''), false);
});

// --- execução (separação pelo `--`) ---

test('executar: sem `--` não há alvo e a suíte é negada (código 2)', () => {
  const r = executar(['turbo', 'run', 'testes:python'], { ...SEM_VARIAVEIS });
  assert.equal(r.codigo, 2);
});

test('executar: alvo depois do `--` é repassado ao comando sem o `--` extra', () => {
  const r = executar(['turbo', 'run', 'testes:python', '--', '--', 'a/test_x.py'], { ...SEM_VARIAVEIS });
  assert.equal(r.codigo, null);
  assert.equal(r.comando, 'turbo');
  assert.deepEqual(r.args, ['run', 'testes:python', '--', 'a/test_x.py']);
  assert.equal(r.alvoTexto, 'a/test_x.py');
});

test('executar: filtro do turbo fica antes do `--`, como flag', () => {
  const r = executar(['turbo', 'run', 'testes:node', '--', '--filter=@phati/scripts'], { ...SEM_VARIAVEIS });
  assert.deepEqual(r.args, ['run', 'testes:node', '--filter=@phati/scripts']);
});

test('executar: --test-name-pattern com valor separado mantém o AAA junto da opção (não vira alvo solto)', () => {
  const r = executar(['node', 'lista.js', '--', '--test-name-pattern', 'AAA'], { ...SEM_VARIAVEIS });
  assert.deepEqual(r.args, ['lista.js', '--test-name-pattern', 'AAA']);
  assert.equal(r.alvoTexto, '--test-name-pattern AAA');
});

test('executar: opção com valor e alvo fora de PADROES saem na ordem da trava: opção+valor, `--`, alvo', () => {
  const r = executar(['node', 'lista.js', '--', '--test-name-pattern', 'AAA', 'turbo/outro.js'], { ...SEM_VARIAVEIS });
  assert.deepEqual(r.args, ['lista.js', '--test-name-pattern', 'AAA', '--', 'turbo/outro.js']);
});

test('separarOpcoes: valor de opção com valor separado fica com ela; alvo sem valor vai a plains', () => {
  const { separarOpcoes } = require('./trava-suite');
  assert.deepEqual(separarOpcoes(['--test-name-pattern', 'AAA', 'x.js']), { flags: ['--test-name-pattern', 'AAA'], plains: ['x.js'] });
  assert.deepEqual(separarOpcoes(['--test-name-pattern=AAA', 'x.js']), { flags: ['--test-name-pattern=AAA'], plains: ['x.js'] });
  assert.deepEqual(separarOpcoes(['--test-name-pattern']), { flags: ['--test-name-pattern'], plains: [] });
});

test('executar: `--checar` sem alvo nega sem executar; com alvo só checa', () => {
  assert.equal(executar(['--checar', '--'], { ...SEM_VARIAVEIS }).codigo, 2);
  assert.deepEqual(executar(['--checar', '--', 'a.py'], { ...SEM_VARIAVEIS }), { codigo: 0 });
});

test('executar: comando vazio com liberação devolve erro de uso', () => {
  assert.equal(executar(['--', 'a.py'], { CI: 'true' }).codigo, 2);
});

// --- CLI: código de saída e propagação ---

function cli(argumentos, ambiente = SEM_VARIAVEIS) {
  return spawnSync(process.execPath, [TRAVA, ...argumentos], { encoding: 'utf8', env: ambiente });
}

test('CLI: sem CI e sem alvo recusa com código 2 e mensagem em stderr', () => {
  const r = cli(['--checar', '--']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Suíte completa local negada/);
});

test('CLI: com alvo, `--checar` sai com 0', () => {
  assert.equal(cli(['--checar', '--', 'a/test_x.py']).status, 0);
});

test('CLI: com CI=true, `--checar` sai com 0 mesmo sem alvo', () => {
  assert.equal(cli(['--checar', '--'], { PATH: process.env.PATH, CI: 'true' }).status, 0);
});

test('CLI: executa o comando e propaga o código de saída do filho', () => {
  assert.equal(cli(['true', '--', 'a/test_x.py']).status, 0);
  assert.equal(cli(['false', '--', 'a/test_x.py']).status, 1);
});

test('CLI: sem liberação não executa o comando (nega antes)', () => {
  const r = cli(['false', '--']);
  assert.equal(r.status, 2);
});

test('CLI: comando inexistente com liberação falha com código 1, sem travar', () => {
  const r = cli(['comando-que-nao-existe-xyz', '--', 'a/test_x.py']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /não executou/);
});

// --- runners de shell usam a trava (sem CI e sem alvo, recusam antes de subir qualquer contêiner) ---

test('testes-python.sh sem CI e sem alvo recusa com código 2 antes de subir o banco', () => {
  const r = spawnSync('bash', [path.join(__dirname, 'testes-python.sh')], { encoding: 'utf8', env: SEM_VARIAVEIS });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Suíte completa local negada/);
});

test('testes-navegador.sh sem CI e sem alvo recusa com código 2 antes de subir a pilha', () => {
  const r = spawnSync('bash', [path.join(__dirname, 'testes-navegador.sh')], { encoding: 'utf8', env: SEM_VARIAVEIS });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Suíte completa local negada/);
});

// --- barreira: todo ponto de entrada de suíte passa pela trava; todo teste de scripts/ roda no testes:node ---

// Devolve as violações da barreira na raiz dada. Vazio = nenhuma.
function violacoesDaBarreira(raiz) {
  const violacoes = [];
  const ler = (p) => fs.readFileSync(path.join(raiz, p), 'utf8');
  const pacotes = ['package.json'];
  const raizPacote = JSON.parse(ler('package.json'));
  for (const w of raizPacote.workspaces || []) pacotes.push(path.join(w, 'package.json'));

  for (const arquivo of pacotes) {
    if (!fs.existsSync(path.join(raiz, arquivo))) continue;
    const scripts = JSON.parse(ler(arquivo)).scripts || {};
    for (const [nome, comando] of Object.entries(scripts)) {
      if (nome !== 'testes' && !nome.startsWith('testes:')) continue;
      if (!comando.includes('trava-suite.js')) violacoes.push(`${arquivo}: script ${nome} sem trava-suite.js`);
    }
  }

  const pasta = path.join(raiz, 'scripts', 'turbo');
  if (fs.existsSync(pasta)) {
    for (const nome of fs.readdirSync(pasta)) {
      if (!/^testes-.*\.sh$/.test(nome)) continue;
      if (!fs.readFileSync(path.join(pasta, nome), 'utf8').includes('trava-suite.js')) {
        violacoes.push(`scripts/turbo/${nome}: sem trava-suite.js`);
      }
    }
  }
  return violacoes;
}

// Arquivos `*.test.js` sob a pasta, sem node_modules.
function testesJs(pasta, base = pasta) {
  const achados = [];
  for (const entrada of fs.readdirSync(pasta, { withFileTypes: true })) {
    if (entrada.name === 'node_modules') continue;
    const caminho = path.join(pasta, entrada.name);
    if (entrada.isDirectory()) achados.push(...testesJs(caminho, base));
    else if (entrada.name.endsWith('.test.js')) achados.push(path.relative(base, caminho));
  }
  return achados;
}

test('barreira: o repositório real não tem ponto de entrada de suíte sem a trava', () => {
  assert.deepEqual(violacoesDaBarreira(RAIZ), []);
});

test('barreira: pega script de suíte sem a trava (fixture em pasta temporária)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trava-barreira-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ workspaces: ['pacote'], scripts: { 'testes:node': 'node --test' } }));
    fs.mkdirSync(path.join(tmp, 'pacote'));
    fs.writeFileSync(path.join(tmp, 'pacote', 'package.json'), JSON.stringify({ scripts: { 'testes:python': 'pytest' } }));
    fs.mkdirSync(path.join(tmp, 'scripts', 'turbo'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scripts', 'turbo', 'testes-novo.sh'), 'pytest\n');
    const violacoes = violacoesDaBarreira(tmp);
    assert.equal(violacoes.length, 3);
    assert.ok(violacoes.some((v) => v.includes('testes:node')));
    assert.ok(violacoes.some((v) => v.includes('pacote/package.json: script testes:python')));
    assert.ok(violacoes.some((v) => v.includes('testes-novo.sh')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('barreira: todo *.test.js de scripts/ casa com o padrão do testes:node (sem editar lista)', () => {
  const pacote = JSON.parse(fs.readFileSync(path.join(RAIZ, 'scripts', 'package.json'), 'utf8'));
  const comando = pacote.scripts['testes:node'];
  // Os padrões saem do script de descoberta (lista-testes-node.js), não do texto do comando: o comando só o chama.
  assert.match(comando, /turbo\/lista-testes-node\.js/, 'testes:node não chama o script de descoberta');
  const { PADROES } = require('./lista-testes-node.js');
  const padroes = PADROES;
  assert.ok(padroes.length > 0, 'testes:node sem padrão de teste');
  const fora = testesJs(path.join(RAIZ, 'scripts')).filter((arquivo) => !padroes.some((p) => path.matchesGlob(arquivo, p)));
  assert.deepEqual(fora, []);
});
