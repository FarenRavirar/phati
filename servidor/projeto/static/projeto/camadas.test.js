// Funções puras de `camadas.js` (T4.1) e o molde das três telas. Sem pacote novo: `node:test`, como `redefinir-senha.test.js`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  mensagemDoErro, urlDoEnvio, montarPublicacao, linhasDoResumo, contarNos, textoDosNos, criarNo, tratarFalha,
  resultadoDaPublicacao, montarNos, opcoesDeNo, rotuloDaRevisao, LIMITE_DE_ITENS_DE_REVISAO, montarItemDeRevisao, pendenciasDeEscolha, avisoDeBloqueio,
  erroDoArquivo, formatarArea, nosAtingidos, marcarOcupado, mostrarFinal, linhaDaColuna, rotuloDoServidor, iniciarEnvio,
  camadasPorEstudo, preencherCamadasEsperadas, preencherTemaDoEstudo, camadasDoEstudo, camadaDaEsperada,
  preencherCamadasDoEstudo, preencherNomeDaCamada, guardarNomeDaPessoa, nomeDaPessoa, iniciarConfirmacao,
  MANTER_DIVISAO, MANTER_LIMITE, MANTER_CULTURA, atualizarDivisao, atualizarHabilitacaoCultura,
} = require('./camadas.js');

const PROJETO = path.join(__dirname, '..', '..');
const TEMPLATES = path.join(PROJETO, 'templates');
const ENVIO = '11111111-2222-3333-4444-555555555555';

test('erro com lista de recusas junta as mensagens, sem valor de atributo nem caminho interno', () => {
  const corpo = { detalhe: 'recusado', erros: ['envio expirado: envie o arquivo de novo', 'feição 3: anel aberto'] };
  assert.equal(mensagemDoErro(422, corpo), 'envio expirado: envie o arquivo de novo feição 3: anel aberto');
});

test('erro conhecido da API vira texto em português; detalhe desconhecido cai na mensagem genérica', () => {
  assert.match(mensagemDoErro(404, { detalhe: 'nao_encontrado' }), /expirado ou você não tem acesso/);
  assert.equal(mensagemDoErro(403, { detalhe: 'negado' }), 'Você não tem permissão para esta ação.');
  assert.equal(mensagemDoErro(500, { detalhe: 'algo_inesperado' }), 'Não foi possível concluir. Tente de novo.');
});

test('arquivo grande demais (413) tem mensagem própria, mesmo sem corpo JSON', () => {
  assert.match(mensagemDoErro(413, {}), /grande demais/);
  assert.match(mensagemDoErro(413, null), /grande demais/);
});

test('URL da prévia troca o id modelo pelo id real do envio', () => {
  const modelo = '/empresa/1/fazenda/2/camadas/envio/00000000-0000-0000-0000-000000000000';
  assert.equal(urlDoEnvio(modelo, ENVIO), `/empresa/1/fazenda/2/camadas/envio/${ENVIO}`);
  assert.equal(urlDoEnvio('/sem/modelo/', ENVIO), '/sem/modelo/');
});

test('publicação sem divisão por coluna leva a sugestão de nó da prévia, feição por feição', () => {
  const campos = {
    estudo_id: '7', camada_id: '', nome: 'Solos sintéticos', tema: 'Solo', origem: 'Levantamento sintético',
    ocultos: ['cpf_sintetico'], coluna_no: '', sistema_confirmado: true,
  };
  const corpo = montarPublicacao(campos, { nos_sugeridos: [4, null, 9] });
  assert.deepEqual(corpo, {
    estudo_id: 7, metadados: { nome: 'Solos sintéticos', tema: 'Solo', origem: 'Levantamento sintético' },
    camada_id: null, camada_esperada_id: null, ocultos: ['cpf_sintetico'], coluna_no: null, nos: [4, null, 9], sistema_confirmado: true,
  });
});

test('publicação com divisão por coluna manda nós vazios: o servidor deriva o nó do nome da coluna (D119)', () => {
  const corpo = montarPublicacao({ estudo_id: '1', camada_id: 'abc', coluna_no: 'talhao', ocultos: [], sistema_confirmado: false },
    { nos_sugeridos: [4, 4] });
  assert.deepEqual(corpo.nos, []);
  assert.equal(corpo.coluna_no, 'talhao');
  assert.equal(corpo.camada_id, 'abc');
  assert.equal(corpo.sistema_confirmado, false);
});

test('prévia sem nós sugeridos ou sem confirmação de sistema não quebra a montagem', () => {
  const corpo = montarPublicacao({ estudo_id: '1', ocultos: [], coluna_no: '' }, {});
  assert.deepEqual(corpo.nos, []);
  assert.equal(corpo.sistema_confirmado, false);
});

test('publicação leva camada_esperada_id quando há seleção e null quando "Não prevista"', () => {
  const base = { estudo_id: '1', ocultos: [], coluna_no: '' };
  assert.equal(montarPublicacao({ ...base, camada_esperada_id: '3' }, {}).camada_esperada_id, 3);
  assert.equal(montarPublicacao({ ...base, camada_esperada_id: '' }, {}).camada_esperada_id, null);
  assert.equal(montarPublicacao(base, {}).camada_esperada_id, null);
});

test('C2: manter divisão omite coluna_no e nos; "Sem divisão" continua mandando null explícito', () => {
  const manter = montarPublicacao(
    { estudo_id: '1', ocultos: [], coluna_no: MANTER_DIVISAO, escolhas: { 1: 2 } }, { nos_sugeridos: [7] },
  );
  assert.equal(Object.hasOwn(manter, 'coluna_no'), false);
  assert.equal(Object.hasOwn(manter, 'nos'), false);
  const sem = montarPublicacao({ estudo_id: '1', ocultos: [], coluna_no: '' }, { nos_sugeridos: [7] });
  assert.equal(sem.coluna_no, null);
  assert.deepEqual(sem.nos, [7]);
});

// Lista de camadas esperadas por estudo (014 R7): o servidor manda um JSON num `data-`; o JS troca as opções sem rota nova.
function documentoComCamadaEsperada() {
  const seletor = { value: '', children: [], replaceChildren(...filhos) { this.children = filhos; } };
  return {
    seletor,
    getElementById: (id) => (id === 'campo_camada_esperada' ? seletor : null),
    createElement: (tag) => ({ tagName: tag, value: '', textContent: '' }),
  };
}

test('camadasPorEstudo lê o JSON do data- e devolve objeto vazio quando ausente ou inválido', () => {
  assert.deepEqual(
    camadasPorEstudo({ dataset: { camadasPorEstudo: '{"7":{"tema":"Uso do Solo","camadas":[{"valor":"3","rotulo":"APP · Área"}]}}' } }),
    { 7: { tema: 'Uso do Solo', camadas: [{ valor: '3', rotulo: 'APP · Área' }] } },
  );
  assert.deepEqual(camadasPorEstudo({ dataset: {} }), {});
  assert.deepEqual(camadasPorEstudo({ dataset: { camadasPorEstudo: '{quebrado' } }), {});
});

test('preencherCamadasEsperadas põe "Não prevista" primeiro, troca pelo estudo e seleciona a camada do envio', () => {
  const porEstudo = { 7: { tema: 'Uso do Solo', camadas: [{ valor: '3', rotulo: 'APP · Área' }] }, 8: { tema: 'Topografia', camadas: [] } };
  const documento = documentoComCamadaEsperada();
  preencherCamadasEsperadas(documento, porEstudo, '7', '3');
  assert.deepEqual(documento.seletor.children.map((opcao) => [opcao.value, opcao.textContent]), [
    ['', 'Não prevista'], ['3', 'APP · Área'],
  ]);
  assert.equal(documento.seletor.value, '3');
  preencherCamadasEsperadas(documento, porEstudo, '8', '3'); // estudo trocado: a camada antiga não pertence a ele
  assert.deepEqual(documento.seletor.children.map((opcao) => opcao.value), ['']);
  assert.equal(documento.seletor.value, '');
});

// Camada existente por camada esperada (L4): o select "Camada" só lista as do estudo escolhido.
function documentoComCamadas() {
  const criarSeletor = (id) => ({ id, value: '', children: [], replaceChildren(...filhos) { this.children = filhos; } });
  const seletorCamada = criarSeletor('campo_camada_id');
  const seletorNome = { value: 'Nome digitado' };
  return {
    seletorCamada, seletorNome,
    getElementById: (id) => ({ campo_camada_id: seletorCamada, campo_nome: seletorNome }[id] || null),
    createElement: (tag) => ({ tagName: tag, value: '', textContent: '' }),
  };
}

const POR_ESTUDO_COM_CAMADAS = {
  7: { tema: 'Uso do Solo', camadas: [], camadas_do_estudo: [
    { valor: 'publico-1', rotulo: 'APP 2025', camada_esperada: 3 },
    { valor: 'publico-2', rotulo: 'APP 2026', camada_esperada: 4 },
  ] },
  8: { tema: 'Topografia', camadas: [], camadas_do_estudo: [] },
};

test('camadasDoEstudo e camadaDaEsperada leem só as camadas do estudo escolhido', () => {
  assert.equal(camadasDoEstudo(POR_ESTUDO_COM_CAMADAS, '7').length, 2);
  assert.equal(camadasDoEstudo(POR_ESTUDO_COM_CAMADAS, '8').length, 0);
  assert.equal(camadaDaEsperada(POR_ESTUDO_COM_CAMADAS, '7', 4).rotulo, 'APP 2026');
  assert.equal(camadaDaEsperada(POR_ESTUDO_COM_CAMADAS, '7', 99), null);
  assert.equal(camadaDaEsperada(POR_ESTUDO_COM_CAMADAS, '8', 3), null);
});

test('preencherCamadasDoEstudo lista o estudo escolhido e seleciona a camada ligada à esperada', () => {
  const documento = documentoComCamadas();
  preencherCamadasDoEstudo(documento, POR_ESTUDO_COM_CAMADAS, '7', '', 4);
  assert.deepEqual(documento.seletorCamada.children.map((opcao) => [opcao.value, opcao.textContent]), [
    ['', 'Nova camada'], ['publico-1', 'APP 2025'], ['publico-2', 'APP 2026'],
  ]);
  assert.equal(documento.seletorCamada.value, 'publico-2');  // a camada da camada esperada 4
  preencherCamadasDoEstudo(documento, POR_ESTUDO_COM_CAMADAS, '8', '', 4);
  assert.deepEqual(documento.seletorCamada.children.map((opcao) => opcao.value), ['']);
  assert.equal(documento.seletorCamada.value, '');
});

test('preencherNomeDaCamada usa o nome da camada existente e devolve o nome da pessoa em Nova camada', () => {
  const documento = documentoComCamadas();
  guardarNomeDaPessoa(documento, 'Nome da pessoa');
  preencherNomeDaCamada(documento, POR_ESTUDO_COM_CAMADAS, '7', 'publico-2');
  assert.equal(documento.seletorNome.value, 'APP 2026');
  preencherNomeDaCamada(documento, POR_ESTUDO_COM_CAMADAS, '7', '');  // sem camada: volta o nome da pessoa
  assert.equal(documento.seletorNome.value, 'Nome da pessoa');
  assert.equal(nomeDaPessoa(documento), 'Nome da pessoa');
});

test('mostrarFinal aponta "Voltar ao estudo" para o estudo escolhido e esconde sem URL', () => {
  const link = { hidden: true, href: '/inicial' };
  const elementos = {
    'publicacao-passos': { hidden: false }, 'formulario-publicacao': { hidden: false },
    'final-nome': { textContent: '' }, 'publicacao-final': { hidden: true }, 'final-estudo': link,
  };
  const documento = { getElementById: (id) => elementos[id] };
  mostrarFinal(documento, 'APP', '/empresa/1/fazenda/2/estudo/9');
  assert.equal(link.href, '/empresa/1/fazenda/2/estudo/9');
  assert.equal(link.hidden, false);
  mostrarFinal(documento, 'APP', '');
  assert.equal(link.hidden, true);
});

test('resultadoDaPublicacao repassa a URL do estudo escolhido para a tela final', () => {
  const link = { hidden: true, href: '' };
  const elementos = {
    'publicacao-erro': { hidden: true, querySelector: () => ({ textContent: '' }) },
    'publicacao-passos': { hidden: false }, 'formulario-publicacao': { hidden: false },
    'final-nome': { textContent: '' }, 'publicacao-final': { hidden: true }, 'final-estudo': link,
  };
  resultadoDaPublicacao({ getElementById: (id) => elementos[id] }, 201, {}, 'APP', '/estudo/9');
  assert.equal(link.href, '/estudo/9');
  assert.equal(elementos['publicacao-final'].hidden, false);
});

test('preencherTemaDoEstudo troca o tema pelo do estudo escolhido e limpa quando não há estudo', () => {
  const seletor = { value: 'Tema antigo' };
  const documento = { getElementById: (id) => (id === 'campo_tema' ? seletor : null) };
  const porEstudo = { 7: { tema: 'Uso do Solo', camadas: [] }, 8: { tema: 'Topografia', camadas: [] } };
  preencherTemaDoEstudo(documento, porEstudo, '8');
  assert.equal(seletor.value, 'Topografia');
  preencherTemaDoEstudo(documento, porEstudo, '');
  assert.equal(seletor.value, '');
  preencherTemaDoEstudo(documento, porEstudo, '9');
  assert.equal(seletor.value, '');
});

test('trocar o estudo na confirmação atualiza o campo de tema na tela', async () => {
  const criar = (extra = {}) => ({
    hidden: false, value: '', checked: false, dataset: {}, children: [], listeners: {},
    addEventListener(evento, fn) { this.listeners[evento] = fn; },
    append(...filhos) { this.children.push(...filhos); },
    replaceChildren(...filhos) { this.children = filhos; },
    querySelector: () => criar(), setAttribute() {}, removeAttribute() {},
    ...extra,
  });
  const elementos = {
    'publicacao-carregando': criar(), 'campo-ocultos': criar(), 'campo_coluna_no': criar(), 'revisao-nos': criar(),
    'campo_estudo_id': criar({ value: '7' }), 'campo_camada_esperada': criar({ value: '' }),
    'campo_tema': criar({ value: 'Tema antigo' }), 'formulario-publicacao': criar(), 'publicar': criar(),
  };
  const documento = { getElementById: (id) => elementos[id], createElement: () => criar(), querySelectorAll: () => [] };
  const secao = { dataset: {
    apiPrevia: '/previa',
    camadasPorEstudo: JSON.stringify({ 7: { tema: 'Uso do Solo', camadas: [] }, 8: { tema: 'Topografia', camadas: [] } }),
  } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ colunas: [] }) });
  try {
    await iniciarConfirmacao(documento, secao);
    assert.equal(elementos.campo_tema.value, 'Uso do Solo');
    elementos.campo_estudo_id.value = '8';
    elementos.campo_estudo_id.listeners.change();
    assert.equal(elementos.campo_tema.value, 'Topografia');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resumo mostra ausente como "Sem dados" e zero como zero (R10: ausente nunca vira zero)', () => {
  const linhas = Object.fromEntries(linhasDoResumo({ formato: 'shapefile', sistema: null, contagem: 0, transformacao: '' }));
  assert.equal(linhas.Referência, 'Sem dados');
  assert.equal(linhas.Feições, '0');
  assert.equal(linhas.Transformação, 'Sem dados'); // texto vazio do servidor é ausente, não valor
  assert.equal(linhas.Formato, 'Shapefile');
});

test('resumo de envio antigo mostra "Sem informação" no arquivo e no nome, e "Sem dados" na área ausente', () => {
  const linhas = Object.fromEntries(linhasDoResumo({
    nome_original: null, nome_camada: null, area_somada_m2: null, contagem: 3, tipo: 'Polygon',
    sistema: null, transformacao: null, nos_sugeridos: [], nos_da_fazenda: [],
  }));
  assert.equal(linhas.Arquivo, 'Sem informação');
  assert.equal(linhas['Nome da camada'], 'Sem informação');
  assert.equal(linhas.Tipo, undefined); // o tipo do envio saiu (spec 014, R7)
  assert.equal(linhas['Área somada'], 'Sem dados');
  assert.equal(linhas.Feições, '3 · Polygon');
  assert.equal(linhas.Transformação, 'Sem dados');
  assert.equal(linhas['Nós atingidos'], 'Nenhum nó');
});

test('resumo com dado mostra o arquivo, o nome e a área somada como vieram', () => {
  const linhas = Object.fromEntries(linhasDoResumo({
    nome_original: 'camada.zip', nome_camada: 'APP 2026', area_somada_m2: 1234.5, contagem: 2,
    tipo: null, sistema: 'SIRGAS 2000', nos_sugeridos: [], nos_da_fazenda: [],
  }));
  assert.equal(linhas.Arquivo, 'camada.zip');
  assert.equal(linhas['Nome da camada'], 'APP 2026');
  assert.equal(linhas.Tipo, undefined);
  assert.equal(linhas['Área somada'], '0,12 ha'); // 1234,5 m² em hectares
  assert.equal(linhas.Feições, '2');
  assert.equal(linhas.Referência, 'SIRGAS 2000');
  assert.equal(linhas['Dentro da fazenda'], 'Sem dados');
});

test('erroDoArquivo recusa o que a API recusaria (sem arquivo, tipo, vazio, tamanho) e aceita o arquivo válido', () => {
  const aceita = '.zip,.kml,.kmz,.geojson,.json';
  const limite = 50 * 1024 * 1024;
  assert.equal(erroDoArquivo(null, aceita, limite), 'Escolha um arquivo para enviar.');
  assert.match(erroDoArquivo({ name: 'camada.shp', size: 10 }, aceita, limite), /^Formato de arquivo não aceito/);
  assert.match(erroDoArquivo({ name: 'semextensao', size: 10 }, aceita, limite), /^Formato de arquivo não aceito/);
  assert.equal(erroDoArquivo({ name: 'camada.geojson', size: 0 }, aceita, limite), 'O arquivo está vazio. Escolha outro arquivo.');
  assert.match(erroDoArquivo({ name: 'camada.zip', size: limite + 1 }, aceita, limite), /grande demais/);
  assert.equal(erroDoArquivo({ name: 'CAMADA.ZIP', size: limite }, aceita, limite), null);
});

test('erroDoArquivo lista os formatos aceitos separados por vírgula com espaço', () => {
  assert.equal(erroDoArquivo({ name: 'camada.shp', size: 10 }, '.zip,.kml', 1000),
    'Formato de arquivo não aceito. Envie um destes: .zip, .kml.');
});

test('formatarArea: ausente vira "Sem dados"; zero continua zero (R10); a área sai em hectares, a unidade da tabela de fazendas', () => {
  assert.equal(formatarArea(null), 'Sem dados');
  assert.equal(formatarArea(undefined), 'Sem dados');
  assert.equal(formatarArea(0), '0 ha');
  assert.equal(formatarArea(12345678), '1.234,57 ha');
});

test('rotuloDoServidor põe em português os valores da API na tela e deixa o valor sem entrada como veio', () => {
  assert.equal(rotuloDoServidor('poligono'), 'polígono');
  assert.equal(rotuloDoServidor('equivalencia'), 'equivalência');
  assert.equal(rotuloDoServidor('geojson'), 'GeoJSON');
  assert.equal(rotuloDoServidor('valor_novo'), 'valor_novo');
});

test('nosAtingidos lista os nós das feições pelo nome do servidor, sem repetir nem trazer nó de fora', () => {
  const previa = { nos_sugeridos: [7, null, 7, 9], nos_da_fazenda: [{ no: 7, nome: 'Retiro Norte' }, { no: 8, nome: 'Retiro Sul' }, { no: 9, nome: 'Gleba' }] };
  assert.equal(nosAtingidos(previa), 'Retiro Norte, Gleba');
  assert.equal(nosAtingidos({ nos_sugeridos: [null], nos_da_fazenda: [] }), 'Nenhum nó');
  assert.equal(nosAtingidos({}), 'Nenhum nó');
});

test('nosAtingidos inclui o segundo nó da feição que cruza dois nós e os dois nós do empate (sugerido nulo)', () => {
  const nosDaFazenda = [{ no: 7, nome: 'Retiro Norte' }, { no: 8, nome: 'Retiro Sul' }, { no: 9, nome: 'Gleba' }];
  // cruzamento: feição 1 sugere o nó 7 e também cruza o 8; empate: feição 2 sem sugerido, entre o 8 e o 9
  const cruzamento = { nos_sugeridos: [7], nos_da_fazenda: nosDaFazenda, revisao: [
    { indice: 1, motivo: 'maior_area', sugerido: 7, areas: [{ no: 7, nome: 'Retiro Norte', area: 10 }, { no: 8, nome: 'Retiro Sul', area: 5 }] },
  ] };
  assert.equal(nosAtingidos(cruzamento), 'Retiro Norte, Retiro Sul');
  const empate = { nos_sugeridos: [null], nos_da_fazenda: nosDaFazenda, revisao: [
    { indice: 1, motivo: 'empate', sugerido: null, areas: [{ no: 8, nome: 'Retiro Sul', area: 5 }, { no: 9, nome: 'Gleba', area: 5 }] },
  ] };
  assert.equal(nosAtingidos(empate), 'Retiro Sul, Gleba');
  // "Nenhum nó" só quando não há interseção alguma: feição fora de todos os nós (sem áreas) não entra
  const semIntersecao = { nos_sugeridos: [null], nos_da_fazenda: nosDaFazenda, revisao: [
    { indice: 1, motivo: 'sem_intersecao', sugerido: null, areas: [] },
  ] };
  assert.equal(nosAtingidos(semIntersecao), 'Nenhum nó');
});

test('linhaDaColuna põe nome, tipo e preenchidas por textContent; tipo ausente vira "Sem dados"', () => {
  const documento = { createElement: (marcador) => ({ marcador, children: [], className: '', append(...nos) { this.children.push(...nos); } }) };
  const li = linhaDaColuna(documento, { nome: '<b>x</b>', tipo: null, preenchidas: 2 });
  assert.equal(li.marcador, 'li');
  assert.equal(li.children[0].textContent, '<b>x</b>');
  assert.equal(li.children[0].className, 'ag-mono');
  assert.equal(li.children[1].textContent, 'Sem dados');
  assert.equal(li.children[2].textContent, '2 preenchidas');
  const uma = linhaDaColuna(documento, { nome: 'valor', tipo: 'numero', preenchidas: 1 });
  assert.equal(uma.children[1].textContent, 'número');
  assert.equal(uma.children[2].textContent, '1 preenchida');
});

test('contagem de nós separa feição com sugestão de feição sem nó', () => {
  assert.deepEqual(contarNos([1, null, 2, null]), { comNo: 2, semNo: 2 });
  assert.equal(textoDosNos([1, 2]), '2 feições com nó sugerido.');
  assert.match(textoDosNos([null]), /0 feições com nó sugerido e 1 sem nó: ficam na própria fazenda/);
  assert.equal(textoDosNos([]), '0 feições com nó sugerido.');
});

test('texto vindo do arquivo com marcação entra como texto, nunca como HTML (R21)', () => {
  const documento = { createElement: (marcador) => ({ tagName: marcador, textContent: '', innerHTML: '' }) };
  const hostil = '<script>alert("x")</script><img src=x onerror=alert(1)>';
  const no = criarNo(documento, 'li', hostil);
  assert.equal(no.textContent, hostil);
  assert.equal(no.innerHTML, '');
  assert.equal(no.tagName, 'li');
});

test('as três telas carregam camadas.js por src, com nonce, e não levam script inline', () => {
  for (const nome of ['camadas_envio.html', 'camadas_previa.html', 'camadas_confirmacao.html']) {
    const html = fs.readFileSync(path.join(TEMPLATES, nome), 'utf8');
    assert.match(html, /<script src="\{% static 'projeto\/camadas\.js' %\}" \{% csp_nonce_attr %\}><\/script>/, nome);
    assert.doesNotMatch(html, /<script>(?!<\/script>)/, nome);
  }
});

// Falha que escapa do fluxo vira aviso na tela (o `iniciar` de `camadas.js` não deixa promise sem tratamento).
function documentoComAviso() {
  const aviso = { hidden: true, querySelector: () => ({ textContent: '' }) };
  return { aviso, getElementById: () => aviso };
}

test('tratarFalha mostra o aviso quando a promessa rejeita, e não mostra quando resolve', async () => {
  const falhou = documentoComAviso();
  await tratarFalha(Promise.reject(new Error('quebra')), falhou, 'previa-erro');
  assert.equal(falhou.aviso.hidden, false);
  const ok = documentoComAviso();
  await tratarFalha(Promise.resolve('fim'), ok, 'previa-erro');
  assert.equal(ok.aviso.hidden, true);
});

// Sequência de publicação: uma tentativa recusada (422) e depois aceita (201). O erro antigo não pode ficar na tela.
function documentoDaPublicacao() {
  const elementos = {
    'publicacao-erro': { hidden: true, querySelector: () => ({ textContent: '' }) },
    'publicacao-passos': { hidden: false },
    'formulario-publicacao': { hidden: false },
    'final-nome': { textContent: '' },
    'publicacao-final': { hidden: true },
  };
  return { elementos, getElementById: (id) => elementos[id] };
}

test('uma publicação recusada e depois aceita leva à tela final e tira o erro antigo', () => {
  const documento = documentoDaPublicacao();
  resultadoDaPublicacao(documento, 422, { erros: ['tema do arquivo diferente do tema do estudo'] }, 'APP 2026');
  assert.equal(documento.elementos['publicacao-erro'].hidden, false);
  assert.equal(documento.elementos['publicacao-final'].hidden, true);
  assert.equal(documento.elementos['formulario-publicacao'].hidden, false);
  resultadoDaPublicacao(documento, 201, { versao: 2 }, 'APP 2026');
  assert.equal(documento.elementos['publicacao-erro'].hidden, true);
  assert.equal(documento.elementos['publicacao-final'].hidden, false);
  assert.equal(documento.elementos['final-nome'].textContent, 'APP 2026');
});

test('mostrarFinal esconde o formulário e as etapas, e põe o nome só por textContent (R21)', () => {
  const elementos = {
    'publicacao-passos': { hidden: false }, 'formulario-publicacao': { hidden: false },
    'final-nome': { textContent: '' }, 'publicacao-final': { hidden: true },
  };
  mostrarFinal({ getElementById: (id) => elementos[id] }, '<img src=x onerror=alert(1)>');
  assert.equal(elementos['publicacao-passos'].hidden, true);
  assert.equal(elementos['formulario-publicacao'].hidden, true);
  assert.equal(elementos['publicacao-final'].hidden, false);
  assert.equal(elementos['final-nome'].textContent, '<img src=x onerror=alert(1)>');
});

test('marcarOcupado troca o ícone pelo giro e desabilita; livre devolve o ícone', () => {
  const icone = { replaceWith(novo) { this.substituto = novo; } };
  let giroAtual = null;
  const botao = {
    disabled: false, atributos: {},
    querySelector: (seletor) => (seletor === 'svg' ? icone : seletor === '.ag-giro' ? giroAtual : null),
    setAttribute(nome, valor) { this.atributos[nome] = valor; },
    removeAttribute(nome) { delete this.atributos[nome]; },
    prepend() { throw new Error('com ícone, o giro troca o ícone e não vai na frente'); },
  };
  const documento = { createElement: () => ({ className: '', setAttribute() {}, replaceWith(novo) { this.substituto = novo; } }) };
  marcarOcupado(documento, botao, true);
  assert.equal(botao.disabled, true);
  assert.equal(botao.atributos['aria-busy'], 'true');
  assert.equal(icone.substituto.className, 'ag-giro');
  giroAtual = icone.substituto;
  marcarOcupado(documento, botao, false);
  assert.equal(botao.disabled, false);
  assert.equal(botao.atributos['aria-busy'], undefined);
  assert.equal(giroAtual.substituto, icone);
});

test('marcarOcupado sem ícone põe o giro na frente e o tira no fim', () => {
  let giro = null;
  const botao = {
    disabled: false, atributos: {},
    querySelector: (seletor) => (seletor === '.ag-giro' ? giro : null),
    setAttribute() {}, removeAttribute() {}, prepend(no) { giro = no; },
  };
  const documento = { createElement: () => ({ className: '', setAttribute() {}, remove() { this.removido = true; } }) };
  marcarOcupado(documento, botao, true);
  assert.equal(giro.className, 'ag-giro');
  marcarOcupado(documento, botao, false);
  assert.equal(giro.removido, true);
});

test('a tela final traz "Camada publicada" e a frase de análise, sem dizer que a versão está vigente', () => {
  const final = fs.readFileSync(path.join(TEMPLATES, 'camadas_confirmacao.html'), 'utf8');
  assert.ok(final.includes('Camada publicada'));
  assert.ok(final.includes('A versão vigente não muda até a aprovação.'));
});

// Escolha de nó por feição da revisão (R7): a escolha da pessoa vence a sugestão só nas feições da lista; o resto segue a
// sugestão. "Própria fazenda" é nó nulo.
test('montarNos usa a escolha da pessoa nas feições da revisão e a sugestão no resto', () => {
  const previa = { nos_sugeridos: [7, null, 9] };
  assert.deepEqual(montarNos(previa, {}), [7, null, 9]);
  assert.deepEqual(montarNos(previa, { 1: 8, 2: 5 }), [8, 5, 9]);
  assert.deepEqual(montarNos(previa, { 1: null }), [null, null, 9]); // "Própria fazenda" (null) vence a sugestão 7
});

test('montarPublicacao repassa as escolhas em nos e não manda nós quando há divisão por coluna', () => {
  const previa = { nos_sugeridos: [7, null] };
  const base = { estudo_id: '1', nome: 'n', tema: 't', origem: 'o', camada_id: '', ocultos: [], coluna_no: '', sistema_confirmado: true };
  assert.deepEqual(montarPublicacao({ ...base, escolhas: { 2: 4 } }, previa).nos, [7, 4]);
  assert.deepEqual(montarPublicacao({ ...base, escolhas: { 1: null } }, previa).nos, [null, null]); // própria fazenda
  assert.deepEqual(montarPublicacao({ ...base, coluna_no: 'Talhão', escolhas: { 1: 3 } }, previa).nos, []);
});

test('opcoesDeNo põe "Própria fazenda" primeiro e os nós da fazenda depois, com o nome do servidor', () => {
  assert.deepEqual(opcoesDeNo([{ no: 3, nome: 'Talhão 1' }]), [
    { valor: '', rotulo: 'Própria fazenda' }, { valor: '3', rotulo: 'Talhão 1' },
  ]);
  assert.deepEqual(opcoesDeNo([]), [{ valor: '', rotulo: 'Própria fazenda' }]);
});

test('rotuloDaRevisao diz o motivo sem interpretar o arquivo, e o limite é uma constante nomeada', () => {
  assert.match(rotuloDaRevisao({ indice: 2, motivo: 'sem_intersecao', areas: [] }), /fora de todos os nós/);
  assert.match(rotuloDaRevisao({ indice: 1, motivo: 'empate', areas: [{ no: 1 }, { no: 2 }] }), /empate/);
  assert.match(rotuloDaRevisao({ indice: 3, motivo: 'maior_area', areas: [{ no: 1 }, { no: 2 }] }), /cruza 2 nós/);
  assert.equal(LIMITE_DE_ITENS_DE_REVISAO, 50);
});

// Acessibilidade da revisão: o rótulo de cada select aponta ao select pelo `for` (= id do select).
function documentoFalso() {
  const criar = (tag) => {
    const no = { tagName: tag, id: '', htmlFor: '', value: '', textContent: '', dataset: {}, children: [] };
    no.append = (...filhos) => no.children.push(...filhos);
    no.querySelector = () => null;
    return no;
  };
  return { createElement: criar };
}

test('montarItemDeRevisao liga o rótulo ao select pelo for = id, e o select traz as opções da fazenda', () => {
  const item = { indice: 3, motivo: 'empate', sugerido: null, areas: [{}, {}] };
  const [rotulo, seletor] = montarItemDeRevisao(documentoFalso(), item, [{ no: 9, nome: 'Talhão 9' }]).children;
  assert.equal(seletor.id, 'revisao_no_3');
  assert.equal(rotulo.htmlFor, seletor.id);
  assert.match(rotulo.textContent, /empate/);
  assert.deepEqual(seletor.children.map((opcao) => opcao.textContent), ['Escolha o nó', 'Própria fazenda', 'Talhão 9']); // item de empate
});

// Molde dos campos (componentes/campo.html): cada item é um `div.ag-campo` com o rótulo `ag-rotulo` antes do `ag-controle`.
test('montarItemDeRevisao usa o molde de campo: div.campo, rótulo antes do select, mesmas classes', () => {
  const item = { indice: 1, motivo: 'empate', sugerido: null, areas: [{}, {}] };
  const campo = montarItemDeRevisao(documentoFalso(), item, [{ no: 9, nome: 'Talhão 9' }]);
  assert.equal(campo.className, 'ag-campo');
  const [rotulo, seletor] = campo.children;
  assert.equal(rotulo.className, 'ag-rotulo');
  assert.equal(seletor.className, 'ag-controle');
  assert.equal(rotulo.htmlFor, seletor.id);
});

// Escolha explícita de "Própria fazenda" numa feição que tem sugestão: publica nó nulo; sem mexer, vale a sugestão.
test('escolher Própria fazenda numa feição com sugestão publica null, e sem mexer vale a sugestão', () => {
  const previa = { nos_sugeridos: [7, 8] };
  assert.deepEqual(montarNos(previa, { 1: null }), [null, 8]);
  assert.deepEqual(montarNos(previa, {}), [7, 8]);
  assert.deepEqual(opcoesDeNo([{ no: 7, nome: 'G1' }])[0], { valor: '', rotulo: 'Própria fazenda' });
});

// Empate (R7): "Escolha o nó" pré-selecionado e desabilitado; sem escolha, a publicação é bloqueada antes da API.
function documentoComSelects(selects) {
  // Honra o seletor `[data-empate="true"]`, como o DOM real faz.
  return { querySelectorAll: (seletor) => (seletor.includes('data-empate="true"') ? selects.filter((s) => s.dataset.empate === 'true') : selects) };
}

test('empate sem escolha bloqueia a publicação; com nó escolhido, libera; fora de nó (sem empate) não bloqueia', () => {
  const documento = (valores) => documentoComSelects(valores.map((valor) => ({ dataset: { empate: 'true' }, value: valor })));
  assert.equal(pendenciasDeEscolha(documento([''])), 1);
  assert.equal(pendenciasDeEscolha(documento(['3'])), 0);
  assert.equal(pendenciasDeEscolha(documentoComSelects([{ dataset: { empate: 'false' }, value: '' }])), 0);
});

test('o select de empate começa em "Escolha o nó", desabilitado, e o de cruzamento com maior área começa no sugerido', () => {
  const empate = montarItemDeRevisao(documentoFalso(), { indice: 1, motivo: 'empate', sugerido: null, areas: [{}, {}] }, [{ no: 9, nome: 'T9' }]);
  const [, seletorEmpate] = empate.children;
  assert.equal(seletorEmpate.dataset.empate, 'true');
  assert.equal(seletorEmpate.children[0].textContent, 'Escolha o nó');
  assert.equal(seletorEmpate.children[0].disabled, true);
  assert.equal(seletorEmpate.value, '');
  assert.equal(seletorEmpate.children.some((o) => o.textContent === 'Própria fazenda'), true);
});

test('avisoDeBloqueio devolve o texto só quando falta escolha de empate (bloqueio no cliente, antes da API)', () => {
  const com = (valor) => documentoComSelects([{ dataset: { empate: 'true' }, value: valor }]);
  assert.equal(avisoDeBloqueio(com('')), 'Escolha o nó das feições em empate antes de publicar.');
  assert.equal(avisoDeBloqueio(com('4')), null);
});

test('rotuloDaRevisao diz "fora de todos os nós" também para o abaixo do limiar, e o de comprimento e contagem como cruzamento', () => {
  assert.match(rotuloDaRevisao({ indice: 4, motivo: 'abaixo_do_limiar', areas: [{}] }), /fora de todos os nós/);
  assert.match(rotuloDaRevisao({ indice: 5, motivo: 'maior_comprimento', areas: [{}, {}] }), /cruza 2 nós/);
});

// --- envio com POST em andamento (T4.1): o arquivo fica travado até a resposta ---

// Documento falso do formulário de envio: só os ids e métodos que `iniciarEnvio` usa. O `fetch` fica pendente até a teste responder.
function cenarioDeEnvio(dados = {}) {
  const criar = (extra = {}) => ({ hidden: false, disabled: false, dataset: {}, textContent: '', value: '', className: '',
    listeners: {}, addEventListener(evento, fn) { this.listeners[evento] = fn; }, setAttribute() {}, removeAttribute() {},
    querySelector: () => null, prepend() {}, ...extra });
  const textoAviso = { textContent: '' };
  const elementos = {
    'zona-envio': criar(), 'arquivo-nome': criar(), 'arquivo-escolhido': criar({ hidden: true }), enviar: criar({ disabled: true }),
    campo_arquivo: criar({ files: [] }), 'remover-arquivo': criar(), 'campo_nome_camada': criar(),
    'aviso-envio': criar({ hidden: true, querySelector: () => textoAviso }),
    'formulario-envio': criar({ querySelector: () => ({ value: 'token' }) }),
  };
  const documento = {
    getElementById: (id) => elementos[id], querySelector: () => criar(), createElement: () => criar(),
  };
  const secao = { dataset: { aceita: '.zip', limiteBytes: '1000', apiCriar: '/api/criar', urlPrevia: '/previa/x', ...dados } };
  const pendentes = [];
  const chamadas = [];
  globalThis.fetch = (url, opcoes) => { chamadas.push({ url, opcoes }); return new Promise((resolver, rejeitar) => pendentes.push({ resolver, rejeitar })); };
  iniciarEnvio(documento, secao);
  const arquivo = (nome) => Object.assign(new Blob(['x']), { name: nome });
  const escolher = (nome) => { elementos.campo_arquivo.files = [arquivo(nome)]; elementos.campo_arquivo.listeners.change(); };
  const submeter = () => elementos['formulario-envio'].listeners.submit({ preventDefault() {} });
  return { elementos, textoAviso, chamadas, pendentes, escolher, submeter };
}

test('remover o arquivo durante o POST não o tira da tela', async () => {
  const cenario = cenarioDeEnvio();
  const { elementos, escolher, submeter, pendentes } = cenario;
  const originalFetch = globalThis.fetch;
  try {
    escolher('camada.zip');
    const envio = submeter();
    elementos['remover-arquivo'].listeners.click();
    assert.equal(elementos['arquivo-escolhido'].hidden, false);
    assert.equal(elementos['arquivo-nome'].textContent, 'camada.zip');
    pendentes[0].resolver({ status: 422, json: async () => ({ detalhe: 'entrada_invalida' }) });
    await envio;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('selecionar outro arquivo durante o POST não troca o nome nem reabilita o envio', async () => {
  const cenario = cenarioDeEnvio();
  const { elementos, escolher, submeter, pendentes } = cenario;
  const originalFetch = globalThis.fetch;
  try {
    escolher('camada.zip');
    const envio = submeter();
    escolher('outra.zip');
    assert.equal(elementos['arquivo-nome'].textContent, 'camada.zip');
    assert.equal(elementos.enviar.disabled, true);
    pendentes[0].resolver({ status: 422, json: async () => ({ detalhe: 'entrada_invalida' }) });
    await envio;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('envio leva estudo, camada esperada e camada publicada do link ao criar o envio', async () => {
  const cenario = cenarioDeEnvio({ estudo: '7', camadaEsperada: '3', camada: ENVIO });
  const { elementos, escolher, submeter, pendentes, chamadas } = cenario;
  const originalFetch = globalThis.fetch;
  try {
    escolher('camada.zip');
    const envio = submeter();
    assert.equal(chamadas.length, 1);
    assert.equal(chamadas[0].opcoes.body.get('estudo_id'), '7');
    assert.equal(chamadas[0].opcoes.body.get('camada_esperada_id'), '3');
    assert.equal(chamadas[0].opcoes.body.get('camada_id'), ENVIO);
    pendentes[0].resolver({ status: 422, json: async () => ({ detalhe: 'entrada_invalida' }) });
    await envio;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('envio sem camada no link não manda camada_id', async () => {
  const cenario = cenarioDeEnvio({ estudo: '7', camadaEsperada: '3' });
  const { escolher, submeter, pendentes, chamadas } = cenario;
  const originalFetch = globalThis.fetch;
  try {
    escolher('camada.zip');
    const envio = submeter();
    assert.equal(chamadas[0].opcoes.body.has('camada_id'), false);
    pendentes[0].resolver({ status: 422, json: async () => ({ detalhe: 'entrada_invalida' }) });
    await envio;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('submissão repetida durante o POST é ignorada: uma só requisição', async () => {
  const cenario = cenarioDeEnvio();
  const { escolher, submeter, pendentes, chamadas } = cenario;
  const originalFetch = globalThis.fetch;
  try {
    escolher('camada.zip');
    const primeira = submeter();
    submeter();  // sem `await`: se a segunda entrar, o fetch dela fica pendente e o teste falha em vez de travar
    assert.equal(chamadas.length, 1);
    pendentes[0].resolver({ status: 422, json: async () => ({ detalhe: 'entrada_invalida' }) });
    await primeira;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('falha de rede durante o POST libera o envio: aviso, arquivo e botão voltam, e nova tentativa sai', async () => {
  const cenario = cenarioDeEnvio();
  const { elementos, textoAviso, escolher, submeter, pendentes, chamadas } = cenario;
  const originalFetch = globalThis.fetch;
  try {
    escolher('camada.zip');
    const primeira = submeter();
    pendentes[0].rejeitar(new TypeError('network'));
    await primeira;
    assert.equal(textoAviso.textContent, 'Sem conexão com o servidor. Tente de novo.');
    assert.equal(elementos['remover-arquivo'].disabled, false);
    assert.equal(elementos.enviar.disabled, false);
    const segunda = submeter();
    assert.equal(chamadas.length, 2);
    pendentes[1].resolver({ status: 422, json: async () => ({ detalhe: 'entrada_invalida' }) });
    await segunda;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- V4 (spec 014): o nome da pessoa volta quando a escolha deixa de ser uma camada existente ---

// Molde mínimo da confirmação: os ids que `iniciarConfirmacao` usa, com `options` no select, como o DOM real.
function elementoFalso(extra = {}) {
  const elemento = {
    hidden: false, disabled: false, value: '', checked: false, textContent: '',
    dataset: {}, children: [], listeners: {},
    addEventListener(evento, funcao) { this.listeners[evento] = funcao; },
    append(...filhos) { this.children.push(...filhos); },
    prepend(...filhos) { this.children.unshift(...filhos); },
    replaceChildren(...filhos) { this.children = filhos; },
    querySelector: () => null, setAttribute() {}, removeAttribute() {},
    ...extra,
  };
  Object.defineProperty(elemento, 'options', { get() { return this.children; } });
  return elemento;
}

const POR_ESTUDO_V4 = {
  7: { tema: 'Uso do Solo', url: '/empresa/1/fazenda/2/estudo/7', camadas: [
    { valor: '3', rotulo: 'POL · Polígono' },
    { valor: '4', rotulo: 'OUT · Outra' },
    { valor: '5', rotulo: 'SEM · Sem camada' },
  ], camadas_do_estudo: [
    { valor: 'publico-1', rotulo: 'APP 2025', camada_esperada: 3, coluna_no: 'no', tem_divisao: true, coluna_cultura: 'cult', limite: true, tem_item: true },
    { valor: 'publico-2', rotulo: 'APP 2026', camada_esperada: 4, coluna_no: '', tem_divisao: false, coluna_cultura: '', limite: null, tem_item: false },
  ] },
  8: { tema: 'Topografia', url: '/empresa/1/fazenda/2/estudo/8', camadas: [], camadas_do_estudo: [] },
};

function cenarioDaConfirmacao({ estudoId = '7', camadaEsperada = '3', camadaId = 'publico-1', nome = 'APP 2025', nomeEnvio = 'Nome do envio', camadaInvalida = false } = {}) {
  const elementos = {
    'publicacao-carregando': elementoFalso(), 'campo-ocultos': elementoFalso(), 'campo_coluna_no': elementoFalso(),
    'campo_limite': elementoFalso(), 'campo_coluna_cultura': elementoFalso(),
    'revisao-nos': elementoFalso(), 'revisao-bloco': elementoFalso({ hidden: true }), 'revisao-aviso': elementoFalso({ hidden: true }),
    'campo_estudo_id': elementoFalso({ value: estudoId }), 'campo_camada_esperada': elementoFalso({ value: camadaEsperada }),
    'campo_camada_id': elementoFalso({ value: camadaId }), 'campo_nome': elementoFalso({ value: nome }),
    'campo_tema': elementoFalso(), 'campo_origem': elementoFalso(),
    'formulario-publicacao': elementoFalso({ hidden: true, querySelector: () => ({ value: 'token' }) }), 'publicar': elementoFalso(),
    'publicacao-erro': elementoFalso({ hidden: true, querySelector: () => ({ textContent: '' }) }),
    'publicacao-passos': elementoFalso(), 'final-nome': elementoFalso(), 'publicacao-final': elementoFalso({ hidden: true }),
    'final-estudo': elementoFalso({ hidden: true, href: '' }),
    'campo_sistema_confirmado': elementoFalso(),
  };
  return {
    elementos,
    documento: { getElementById: (id) => elementos[id] || null, createElement: () => elementoFalso(), querySelectorAll: () => [] },
    secao: { dataset: { apiPrevia: '/previa', camadasPorEstudo: JSON.stringify(POR_ESTUDO_V4), nomeCamada: nomeEnvio, camadaInvalida: String(camadaInvalida) } },
  };
}

async function abrirCenarioDaConfirmacao(opcoes, previa = { colunas: [], tipo: 'poligono' }) {
  const cenario = cenarioDaConfirmacao(opcoes);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 200, json: async () => previa });
  try {
    await iniciarConfirmacao(cenario.documento, cenario.secao);
  } finally {
    globalThis.fetch = originalFetch;
  }
  return cenario;
}

function trocarEscolha(elemento, valor) {
  elemento.value = valor;
  elemento.listeners.change();
}

function digitarNome(elemento, valor) {
  elemento.value = valor;
  elemento.listeners.input();
}

test('V4: com camada existente o nome é o dela, e Nova camada devolve o nome do envio', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ nome: 'APP 2025', nomeEnvio: 'Nome do envio' });
  assert.equal(elementos.campo_nome.value, 'APP 2025');
  trocarEscolha(elementos.campo_camada_id, '');
  assert.equal(elementos.campo_nome.value, 'Nome do envio');
});

test('V4: Não prevista devolve o nome da pessoa, sem deixar o nome da camada antiga', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ nome: 'APP 2025', nomeEnvio: 'Nome do envio' });
  trocarEscolha(elementos.campo_camada_esperada, '');
  assert.equal(elementos.campo_nome.value, 'Nome do envio');
});

test('V4: outra camada esperada sem camada devolve o nome da pessoa', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ nome: 'APP 2025', nomeEnvio: 'Nome do envio' });
  trocarEscolha(elementos.campo_camada_esperada, '5');
  assert.equal(elementos.campo_nome.value, 'Nome do envio');
});

test('V4: trocar o estudo devolve o nome da pessoa, sem manter o nome da camada do estudo antigo', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ nome: 'APP 2025', nomeEnvio: 'Nome do envio' });
  trocarEscolha(elementos.campo_estudo_id, '8');
  assert.equal(elementos.campo_nome.value, 'Nome do envio');
  assert.equal(elementos.campo_camada_id.value, '');
});

test('V4: escolher outra camada existente preenche o nome dela e voltar a Nova camada devolve o nome da pessoa', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ nome: 'APP 2025', nomeEnvio: 'Nome do envio' });
  trocarEscolha(elementos.campo_camada_id, 'publico-2');
  assert.equal(elementos.campo_nome.value, 'APP 2026');
  trocarEscolha(elementos.campo_camada_id, '');
  assert.equal(elementos.campo_nome.value, 'Nome do envio');
});

test('V4: texto digitado com Nova camada é guardado e devolvido, inclusive ao trocar o estudo', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '', camadaId: '', nome: 'Nome do envio', nomeEnvio: 'Nome do envio' });
  digitarNome(elementos.campo_nome, 'Nome manual');
  trocarEscolha(elementos.campo_camada_id, 'publico-1');
  assert.equal(elementos.campo_nome.value, 'APP 2025');
  trocarEscolha(elementos.campo_camada_id, '');
  assert.equal(elementos.campo_nome.value, 'Nome manual');
  trocarEscolha(elementos.campo_estudo_id, '8');
  assert.equal(elementos.campo_nome.value, 'Nome manual');
});

// Camada do link que deixou de valer: o servidor manda `data-camada-invalida`, e o JS não pode pré-selecionar outra
// camada (nem a que casa com a camada esperada) por conta própria.
test('V4: camada inválida no link não é trocada por outra na abertura da confirmação', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: '', camadaInvalida: true });
  assert.equal(elementos.campo_camada_esperada.value, '3');  // a camada esperada do link continua
  assert.equal(elementos.campo_camada_id.value, '');  // mas nenhuma camada é escolhida sozinha
});

test('V4: sem a marca de camada inválida, a camada ligada à esperada é pré-selecionada como antes', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: '' });
  assert.equal(elementos.campo_camada_id.value, 'publico-1');
});

// Item 1 da revisão da PR #119: desvincular a camada esperada ("Não prevista") mantém a camada existente escolhida.
test('V4: Não prevista mantém a camada existente e o envio manda camada_id dela com camada_esperada_id null', async () => {
  const cenario = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1', nome: 'APP 2025', nomeEnvio: 'Nome do envio' });
  const { elementos } = cenario;
  trocarEscolha(elementos.campo_camada_id, 'publico-1');  // escolha explícita da camada existente
  trocarEscolha(elementos.campo_camada_esperada, '');
  assert.equal(elementos.campo_camada_id.value, 'publico-1');

  const corpos = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opcoes) => {
    corpos.push(JSON.parse(opcoes.body));
    return { status: 201, json: async () => ({}) };
  };
  try {
    await elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(corpos.length, 1);
  assert.equal(corpos[0].camada_id, 'publico-1');
  assert.equal(corpos[0].camada_esperada_id, null);
});

// C2: repúblicação sem alteração. A camada escolhida já é divisão: o select abre em "Manter" e o corpo não leva
// `coluna_no` nem `nos`, para o servidor herdar a divisão (e a cultura) do item anterior (R15).
test('C2: repúblicação sem alteração abre em Manter e omite coluna_no e nos', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  assert.equal(elementos.campo_coluna_no.value, MANTER_DIVISAO);
  const corpos = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opcoes) => {
    corpos.push(JSON.parse(opcoes.body));
    return { status: 201, json: async () => ({}) };
  };
  try {
    await elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(corpos.length, 1);
  assert.equal(Object.hasOwn(corpos[0], 'coluna_no'), false);
  assert.equal(Object.hasOwn(corpos[0], 'nos'), false);
});

test('C2: trocar para camada sem divisão volta o select para "Sem divisão"', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  assert.equal(elementos.campo_coluna_no.value, MANTER_DIVISAO);
  trocarEscolha(elementos.campo_camada_id, 'publico-2');
  assert.equal(elementos.campo_coluna_no.value, '');
});

test('C2: escolher "Sem divisão" de propósito manda coluna_no null', async () => {
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  elementos.campo_coluna_no.value = '';
  const corpos = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opcoes) => {
    corpos.push(JSON.parse(opcoes.body));
    return { status: 201, json: async () => ({}) };
  };
  try {
    await elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(corpos[0].coluna_no, null);
  assert.ok(Array.isArray(corpos[0].nos));
});

test('C2: coluna literal __manter__ é enviada como coluna, não confundida com "Manter"', async () => {
  // Achado de revisão: o valor do comando "Manter" não pode colidir com o nome de uma coluna real.
  const cenario = cenarioDaConfirmacao({ camadaEsperada: '', camadaId: '', nome: 'Nova camada' });
  const { elementos } = cenario;
  const corpos = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opcoes) => {
    if (opcoes && opcoes.method === 'POST') {
      corpos.push(JSON.parse(opcoes.body));
      return { status: 201, json: async () => ({}) };
    }
    return { status: 200, json: async () => ({ colunas: ['__manter__'] }) };
  };
  try {
    await iniciarConfirmacao(cenario.documento, cenario.secao);
    const opcaoColuna = [...elementos.campo_coluna_no.children].find((opcao) => opcao.value === 'coluna:__manter__');
    assert.ok(opcaoColuna);
    elementos.campo_coluna_no.value = opcaoColuna.value;
    await elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(corpos.length, 1);
  assert.equal(corpos[0].coluna_no, '__manter__');
  assert.deepEqual(corpos[0].nos, []);
});

test('C2: mudar só o vínculo preserva a escolha "Sem divisão" da camada', async () => {
  // Achado de revisão: trocar a camada esperada sem trocar a camada não pode voltar o seletor para "Manter".
  const { elementos } = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  trocarEscolha(elementos.campo_camada_id, 'publico-1'); // escolha manual: vira a camada explícita
  assert.equal(elementos.campo_coluna_no.value, MANTER_DIVISAO);
  elementos.campo_coluna_no.value = ''; // a pessoa pediu para retirar a divisão
  trocarEscolha(elementos.campo_camada_esperada, '5'); // vínculo sem camada própria: a camada explícita continua
  assert.equal(elementos.campo_camada_id.value, 'publico-1');
  assert.equal(elementos.campo_coluna_no.value, '');
  const corpos = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opcoes) => {
    corpos.push(JSON.parse(opcoes.body));
    return { status: 201, json: async () => ({}) };
  };
  try {
    await elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(corpos[0].coluna_no, null);
});

// T5.3: limite e coluna de cultura no mesmo molde de "Manter". O corpo só leva a chave quando a marca é explícita;
// "Manter" omite para o servidor herdar o item anterior (R15, A44). "Sem..." manda o nulo/falso explícito.
async function corposDaPublicacao(cenario) {
  const corpos = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opcoes) => {
    corpos.push(JSON.parse(opcoes.body));
    return { status: 201, json: async () => ({}) };
  };
  try {
    await cenario.elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  return corpos;
}

test('T5.3: reenvio abre limite e cultura em Manter e o corpo omite as chaves', async () => {
  const cenario = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  assert.equal(cenario.elementos.campo_limite.value, MANTER_LIMITE);
  assert.equal(cenario.elementos.campo_coluna_cultura.value, MANTER_CULTURA);
  const corpos = await corposDaPublicacao(cenario);
  assert.equal(corpos.length, 1);
  assert.equal(Object.hasOwn(corpos[0], 'limite'), false);
  assert.equal(Object.hasOwn(corpos[0], 'coluna_cultura'), false);
});

test('T5.3: Sem limite manda false explícito', async () => {
  const cenario = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  cenario.elementos.campo_limite.value = '';
  const corpos = await corposDaPublicacao(cenario);
  assert.equal(corpos[0].limite, false);
  assert.equal(Object.hasOwn(corpos[0], 'coluna_cultura'), false);
});

test('T5.3: Marcar como limite manda true', async () => {
  const cenario = await abrirCenarioDaConfirmacao({ camadaEsperada: '3', camadaId: 'publico-1' });
  cenario.elementos.campo_limite.value = 'sim';
  const corpos = await corposDaPublicacao(cenario);
  assert.equal(corpos[0].limite, true);
});

test('T5.3: Sem coluna de cultura manda null e coluna X manda o texto', async () => {
  const cenario = await abrirCenarioDaConfirmacao(
    { camadaEsperada: '3', camadaId: 'publico-1' }, { colunas: ['no', 'cult'], tipo: 'poligono' });
  cenario.elementos.campo_coluna_cultura.value = '';
  assert.equal((await corposDaPublicacao(cenario))[0].coluna_cultura, null);

  const segundo = await abrirCenarioDaConfirmacao(
    { camadaEsperada: '3', camadaId: 'publico-1' }, { colunas: ['no', 'cult'], tipo: 'poligono' });
  segundo.elementos.campo_coluna_cultura.value = 'coluna:cult';
  assert.equal((await corposDaPublicacao(segundo))[0].coluna_cultura, 'cult');
});

test('T5.3: camada sem item não tem "Manter" e manda false/null nas marcas', async () => {
  const cenario = await abrirCenarioDaConfirmacao({ camadaEsperada: '4', camadaId: 'publico-2', nome: 'APP 2026' });
  const opcoesLimite = cenario.elementos.campo_limite.children.map((opcao) => opcao.value);
  assert.equal(opcoesLimite.includes(MANTER_LIMITE), false);
  assert.equal(cenario.elementos.campo_limite.value, '');
  const corpos = await corposDaPublicacao(cenario);
  assert.equal(corpos[0].limite, false);
  assert.equal(Object.hasOwn(corpos[0], 'coluna_cultura'), false); // sem divisão, a cultura fica desabilitada
});

test('T5.3: divisão desabilita a coluna de cultura e a nova divisão reabilita', async () => {
  const cenario = await abrirCenarioDaConfirmacao(
    { camadaEsperada: '3', camadaId: 'publico-1' }, { colunas: ['no', 'cult'], tipo: 'poligono' });
  cenario.elementos.campo_coluna_no.value = '';
  cenario.elementos.campo_coluna_no.listeners.change();
  assert.equal(cenario.elementos.campo_coluna_cultura.disabled, true);
  cenario.elementos.campo_coluna_no.value = 'coluna:no';
  cenario.elementos.campo_coluna_no.listeners.change();
  assert.equal(cenario.elementos.campo_coluna_cultura.disabled, false);
});

test('T5.3: limite só aparece em polígono; em ponto fica desabilitado e a chave é omitida', async () => {
  const cenario = await abrirCenarioDaConfirmacao(
    { camadaEsperada: '3', camadaId: 'publico-1' }, { colunas: [], tipo: 'ponto' });
  assert.equal(cenario.elementos.campo_limite.disabled, true);
  const corpos = await corposDaPublicacao(cenario);
  assert.equal(Object.hasOwn(corpos[0], 'limite'), false);
});

// Item 2 da revisão da PR #119: trocar o estudo durante o POST não muda a URL de "Voltar ao estudo".
test('V4: a URL de Voltar ao estudo usa o estudo capturado antes do POST', async () => {
  const cenario = await abrirCenarioDaConfirmacao();
  const { elementos } = cenario;
  const pendentes = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => new Promise((resolver) => pendentes.push(resolver));
  try {
    const envio = elementos['formulario-publicacao'].listeners.submit({ preventDefault() {} });
    elementos.campo_estudo_id.value = '8';
    pendentes[0]({ status: 201, json: async () => ({}) });
    await envio;
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(elementos['final-estudo'].href, '/empresa/1/fazenda/2/estudo/7');
  assert.equal(elementos['final-estudo'].hidden, false);
});

// 017 R34 (PR 149, P-divisão): a divisão que a pessoa não lê vem sem o nome. "Manter" continua, sem nome e sem coluna.
function documentoComDivisao() {
  const seletores = {};
  for (const id of ['campo_coluna_no', 'campo_coluna_cultura']) {
    seletores[id] = { value: '', disabled: false, children: [], replaceChildren(...filhos) { this.children = filhos; } };
  }
  return {
    seletores,
    getElementById: (id) => seletores[id] || null,
    createElement: (tag) => ({ tagName: tag, value: '', textContent: '' }),
  };
}

test('divisão que a pessoa não lê: "Manter divisão atual" fica selecionado, sem o nome da coluna', () => {
  const documento = documentoComDivisao();
  const porEstudo = { 7: { camadas_do_estudo: [{ valor: 'c1', rotulo: 'APP', coluna_no: '', tem_divisao: true }] } };
  atualizarDivisao(documento, ['talhao'], porEstudo, '7', 'c1');
  const seletor = documento.seletores.campo_coluna_no;
  assert.equal(seletor.value, MANTER_DIVISAO);
  assert.deepEqual(seletor.children.map((opcao) => opcao.textContent), ['Manter divisão atual', 'Sem divisão por coluna', 'talhao']);
});

test('divisão lida pela pessoa: o nome sai no rótulo de "Manter"', () => {
  const documento = documentoComDivisao();
  const porEstudo = { 7: { camadas_do_estudo: [{ valor: 'c1', rotulo: 'APP', coluna_no: 'talhao', tem_divisao: true }] } };
  atualizarDivisao(documento, ['talhao'], porEstudo, '7', 'c1');
  assert.equal(documento.seletores.campo_coluna_no.value, MANTER_DIVISAO);
  assert.equal(documento.seletores.campo_coluna_no.children[0].textContent, 'Manter divisão atual (talhao)');
});

test('camada sem divisão no item: sem "Manter" e com "Sem divisão" selecionado', () => {
  const documento = documentoComDivisao();
  const porEstudo = { 7: { camadas_do_estudo: [{ valor: 'c1', rotulo: 'APP', coluna_no: '', tem_divisao: false }] } };
  atualizarDivisao(documento, ['talhao'], porEstudo, '7', 'c1');
  assert.equal(documento.seletores.campo_coluna_no.value, '');
  assert.equal(documento.seletores.campo_coluna_no.children.some((opcao) => opcao.textContent.startsWith('Manter')), false);
});

test('cultura habilita com "Manter" quando a divisão existe mesmo sem o nome legível', () => {
  const documento = documentoComDivisao();
  documento.seletores.campo_coluna_no.value = MANTER_DIVISAO;
  const porEstudo = { 7: { camadas_do_estudo: [{ valor: 'c1', rotulo: 'APP', coluna_no: '', tem_divisao: true }] } };
  atualizarHabilitacaoCultura(documento, porEstudo, '7', 'c1');
  assert.equal(documento.seletores.campo_coluna_cultura.disabled, false);
});

test('cultura fica desabilitada com "Manter" quando o item não tem divisão', () => {
  const documento = documentoComDivisao();
  documento.seletores.campo_coluna_no.value = MANTER_DIVISAO;
  const porEstudo = { 7: { camadas_do_estudo: [{ valor: 'c1', rotulo: 'APP', coluna_no: '', tem_divisao: false }] } };
  atualizarHabilitacaoCultura(documento, porEstudo, '7', 'c1');
  assert.equal(documento.seletores.campo_coluna_cultura.disabled, true);
});
