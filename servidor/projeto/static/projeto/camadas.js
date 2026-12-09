// Telas de camadas do Administrador (008 T4.1): envio, prévia e publicação. Cada tela chama os endpoints da API do catálogo
// (`catalogo/api.py`); nenhuma regra de permissão ou de domínio mora aqui. Texto que vem do arquivo entra só por
// `textContent` (R21): marcação do arquivo aparece como texto, nunca como HTML.

const TEXTO_DO_DETALHE = {
  nao_encontrado: 'Este envio não está disponível: ele pode ter expirado ou você não tem acesso. Envie o arquivo de novo.',
  negado: 'Você não tem permissão para esta ação.',
  entrada_invalida: 'Algum campo está inválido. Confira o formulário.',
  troca_de_senha_obrigatoria: 'Troque a senha antes de continuar.',
};
// Igual ao `ENVIO_MODELO` de `camadas_paginas.py`: as URLs das telas levam este id no lugar do envio.
const ENVIO_MODELO = '00000000-0000-0000-0000-000000000000';

function mensagemDoErro(status, corpo) {
  if (corpo && Array.isArray(corpo.erros) && corpo.erros.length > 0) return corpo.erros.map(String).join(' ');
  if (corpo && TEXTO_DO_DETALHE[corpo.detalhe]) return TEXTO_DO_DETALHE[corpo.detalhe];
  if (status === 413) return 'O arquivo é grande demais. Reduza o arquivo e envie de novo.';
  return 'Não foi possível concluir. Tente de novo.';
}

function urlDoEnvio(modelo, envioId) {
  return modelo.replace(ENVIO_MODELO, envioId);
}

// Corpo de `catalogo_publicar` (EntradaPublicacao). Com divisão por coluna, o nó vem do nome da coluna (D119) e `nos` fica
// vazio. Sem ela, vai a sugestão de nó da prévia, feição por feição; o servidor recusa o que faltar.
// Acima deste número de itens a revisão não vira lista de selects: a divisão por coluna é o caminho (R7 e R12, tela leve).
const LIMITE_DE_ITENS_DE_REVISAO = 50;
const ROTULO_PROPRIA_FAZENDA = 'Própria fazenda';
const ROTULO_ESCOLHA_NO = 'Escolha o nó';
// Valor do select de divisão que mantém a marca do item anterior: `montarPublicacao` omite `coluna_no` e `nos` (R15).
const MANTER_DIVISAO = '__manter__';
// O mesmo comando nos selects de limite e de coluna de cultura (T5.3): "Manter" omite a chave, para o servidor herdar.
const MANTER_LIMITE = '__manter__';
const MANTER_CULTURA = '__manter__';
// Prefixo dos valores de opção das colunas reais: distingue o comando "Manter" de uma coluna chamada `__manter__` (achado
// de revisão), e `lerCampos` retira o prefixo antes de enviar.
const PREFIXO_COLUNA = 'coluna:';

// Nó de cada feição para a publicação. Feição da revisão recebe a escolha da pessoa (`null` = própria fazenda); as demais, a
// sugestão da prévia. Sem escolha, vale a sugestão.
function montarNos(previa, escolhas) {
  return (previa.nos_sugeridos || []).map((sugerido, indice) => (
    Object.hasOwn(escolhas, indice + 1) ? escolhas[indice + 1] : sugerido
  ));
}

function montarPublicacao(campos, previa) {
  const corpo = {
    estudo_id: Number(campos.estudo_id),
    metadados: { nome: campos.nome, tema: campos.tema, origem: campos.origem },
    camada_id: campos.camada_id || null,
    ocultos: campos.ocultos,
    sistema_confirmado: Boolean(campos.sistema_confirmado),
  };
  // "Manter" omite a chave para o servidor herdar o item anterior (R3, T5.3). `manter_camada_esperada` é o comando
  // explícito; sem ele o vínculo segue como antes (id escolhido ou null para "Não prevista").
  if (!campos.manter_camada_esperada) {
    corpo.camada_esperada_id = campos.camada_esperada_id ? Number(campos.camada_esperada_id) : null;
  }
  // "Manter" não manda `coluna_no` nem `nos`: o servidor herda a divisão (e a cultura) do item anterior (R15). "Sem
  // divisão" manda `null` explícito, que retira a marca. `manter_divisao` vem do select e não colide com uma coluna
  // chamada `__manter__`; sem ele (chamada direta), o valor do comando ainda vale por compatibilidade.
  const manterDivisao = campos.manter_divisao === true
    || (campos.manter_divisao === undefined && campos.coluna_no === MANTER_DIVISAO);
  if (!manterDivisao) {
    corpo.coluna_no = campos.coluna_no || null;
    corpo.nos = campos.coluna_no ? [] : montarNos(previa, campos.escolhas || {});
  }
  // Limite (T5.3): "Manter" omite; "Sem limite" manda false; "Marcar como limite" manda true. Só entra quando o campo
  // existe no formulário, para não mudar o corpo de chamadas antigas.
  if (Object.hasOwn(campos, 'limite') && !campos.manter_limite) {
    corpo.limite = campos.limite === 'sim' || campos.limite === true;
  }
  // Coluna de cultura (T5.3): "Manter" omite; "Sem coluna" manda null; coluna X manda o texto.
  if (Object.hasOwn(campos, 'coluna_cultura') && !campos.manter_cultura) {
    corpo.coluna_cultura = campos.coluna_cultura || null;
  }
  return corpo;
}

// Lista de camadas esperadas por estudo veio do servidor num `data-` da seção (sem rota nova, R7).
function camadasPorEstudo(secao) {
  try {
    return JSON.parse(secao.dataset.camadasPorEstudo || '{}');
  } catch {
    return {};
  }
}

// Troca as opções de "Camada esperada" ao mudar o estudo. A primeira é sempre "Não prevista" (R7); a seleção inicial
// vem do servidor e, ao trocar o estudo, volta para "Não prevista" porque a camada antiga pode ser de outro tema.
function preencherCamadasEsperadas(documento, porEstudo, estudoId, selecionada) {
  const seletor = documento.getElementById('campo_camada_esperada');
  if (!seletor) return;
  const dados = porEstudo?.[String(estudoId)] || {};
  const opcoes = [{ valor: '', rotulo: 'Não prevista' }, ...(dados.camadas || [])];
  seletor.replaceChildren(...opcoes.map(({ valor, rotulo }) => {
    const opcao = documento.createElement('option');
    opcao.value = String(valor);
    opcao.textContent = rotulo;
    return opcao;
  }));
  const desejado = selecionada === null || selecionada === undefined ? '' : String(selecionada);
  seletor.value = opcoes.some((opcao) => opcao.valor === desejado) ? desejado : '';
}

// Camadas existentes de um estudo (L4): o servidor manda só as que a pessoa alcança (`catalogo.alcance`).
function camadasDoEstudo(porEstudo, estudoId) {
  const dados = porEstudo?.[String(estudoId)] || {};
  return dados.camadas_do_estudo || [];
}

// Camada existente ligada a uma camada esperada, ou null. É a que a linha "Publicada" deve pré-selecionar.
function camadaDaEsperada(porEstudo, estudoId, camadaEsperadaId) {
  if (camadaEsperadaId === null || camadaEsperadaId === undefined || camadaEsperadaId === '') return null;
  return camadasDoEstudo(porEstudo, estudoId)
    .find((camada) => String(camada.camada_esperada) === String(camadaEsperadaId)) || null;
}

// Camada existente pelo valor do select "Camada", ou null para "Nova camada" (valor vazio).
function camadaPorId(porEstudo, estudoId, camadaId) {
  if (camadaId === null || camadaId === undefined || camadaId === '') return null;
  return camadasDoEstudo(porEstudo, estudoId)
    .find((camada) => String(camada.valor) === String(camadaId)) || null;
}

// Nome que a pessoa digitou para "Nova camada" (ou o `nome_camada` do envio, quando o servidor pré-seleciona a camada
// existente e sobrescreve o campo). Guardado por documento para não virar nome da camada existente nem sumir.
const nomeDaPessoaPorDocumento = new WeakMap();
// Camada escolhida à mão no select "Camada". Só ela é preservada quando a camada esperada muda para uma sem camada
// própria (inclusive "Não prevista"): a seleção automática pela camada esperada é só preenchimento.
const camadaExplicitaPorDocumento = new WeakMap();

function guardarNomeDaPessoa(documento, nome) {
  nomeDaPessoaPorDocumento.set(documento, String(nome ?? ''));
}

function nomeDaPessoa(documento) {
  return nomeDaPessoaPorDocumento.get(documento) ?? '';
}

function guardarCamadaExplicita(documento, camadaId) {
  camadaExplicitaPorDocumento.set(documento, String(camadaId ?? ''));
}

function camadaExplicita(documento) {
  return camadaExplicitaPorDocumento.get(documento) ?? '';
}

// Nome inicial da pessoa: o `nome_camada` do envio, que o servidor guarda no `data-` porque o campo pode nascer com o
// nome da camada existente; sem o `data-`, vale o que já está no campo.
function iniciarNomeDaPessoa(documento, secao) {
  const campoNome = documento.getElementById('campo_nome');
  const doEnvio = secao?.dataset?.nomeCamada;
  guardarNomeDaPessoa(documento, doEnvio === undefined ? (campoNome ? campoNome.value : '') : doEnvio);
}

// Troca as opções de "Camada" ao mudar o estudo ou a camada esperada (L4): só as camadas do estudo escolhido, mais
// "Nova camada". Sem `selecionada` e com `autoSelecionar`, a camada ligada à camada esperada vem escolhida; sem ligação,
// fica "Nova camada". A confirmação desliga `autoSelecionar` quando a camada do link deixou de valer: a tela pede nova
// escolha e não pode pré-selecionar outra camada sozinha.
function preencherCamadasDoEstudo(documento, porEstudo, estudoId, selecionada, camadaEsperadaId, autoSelecionar = true) {
  const seletor = documento.getElementById('campo_camada_id');
  if (!seletor) return;
  const camadas = camadasDoEstudo(porEstudo, estudoId);
  const opcoes = [{ valor: '', rotulo: 'Nova camada' }, ...camadas.map((camada) => ({ valor: String(camada.valor), rotulo: camada.rotulo }))];
  seletor.replaceChildren(...opcoes.map(({ valor, rotulo }) => {
    const opcao = documento.createElement('option');
    opcao.value = valor;
    opcao.textContent = rotulo;
    return opcao;
  }));
  const casada = autoSelecionar ? camadaDaEsperada(porEstudo, estudoId, camadaEsperadaId) : null;
  const desejado = selecionada === null || selecionada === undefined || selecionada === ''
    ? (casada ? String(casada.valor) : '')
    : String(selecionada);
  seletor.value = opcoes.some((opcao) => opcao.valor === desejado) ? desejado : '';
}

// Nome da camada coerente com a escolha (L4): com camada existente, o nome dela; com "Nova camada" (ou camada esperada
// sem camada), devolve o nome da pessoa, nunca o da camada antiga. Não apaga o que ela digitou à mão em "Nova camada".
function preencherNomeDaCamada(documento, porEstudo, estudoId, camadaId) {
  const campoNome = documento.getElementById('campo_nome');
  if (!campoNome) return;
  const camada = camadaPorId(porEstudo, estudoId, camadaId);
  campoNome.value = camada ? camada.rotulo : nomeDaPessoa(documento);
}

// O tema acompanha o estudo escolhido (R7): o mesmo JSON das camadas esperadas traz o tema de cada estudo.
function preencherTemaDoEstudo(documento, porEstudo, estudoId) {
  const seletor = documento.getElementById('campo_tema');
  if (!seletor) return;
  const dados = porEstudo?.[String(estudoId)] || {};
  seletor.value = dados.tema || '';
}

// Opções do select de uma feição: a própria fazenda (nó nulo) e os nós ativos da fazenda, vindos do servidor.
function opcoesDeNo(nosDaFazenda) {
  return [{ valor: '', rotulo: ROTULO_PROPRIA_FAZENDA }, ...nosDaFazenda.map((no) => ({ valor: String(no.no), rotulo: no.nome }))];
}

// Texto da feição na revisão, sem interpretar nada do arquivo: o motivo vem do servidor (`sugerir_no`).
function rotuloDaRevisao(item) {
  if (item.motivo === 'sem_intersecao' || item.motivo === 'abaixo_do_limiar') return `Feição ${item.indice}: fora de todos os nós. Fica na própria fazenda.`;
  if (item.motivo === 'empate') return `Feição ${item.indice}: empate entre os dois maiores nós. Escolha o nó.`;
  return `Feição ${item.indice}: cruza ${item.areas.length} nós. Confira o nó sugerido.`;
}

const SEM_INFORMACAO = 'Sem informação';
const SEM_DADOS = 'Sem dados';

// Rótulo na tela para os valores que a API devolve (os valores em si não mudam). Sem entrada aqui, mostra o valor como veio.
const ROTULOS_DO_SERVIDOR = {
  shapefile: 'Shapefile', kml: 'KML', kmz: 'KMZ', geojson: 'GeoJSON',
  ponto: 'ponto', linha: 'linha', poligono: 'polígono',
  nenhuma: 'nenhuma', equivalencia: 'equivalência', aproximada: 'aproximada',
  numero: 'número', texto: 'texto', booleano: 'booleano',
};
function rotuloDoServidor(valor) {
  return Object.hasOwn(ROTULOS_DO_SERVIDOR, valor) ? ROTULOS_DO_SERVIDOR[valor] : valor;
}

// Área somada em hectares, a unidade da tabela de fazendas ("Área (ha)"): m² ÷ 10 000. Ausente vira "Sem dados"; zero é zero (R10).
const M2_POR_HA = 10000;
function formatarArea(areaM2) {
  if (areaM2 === null || areaM2 === undefined) return SEM_DADOS;
  return `${(Number(areaM2) / M2_POR_HA).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} ha`;
}

// Nós atingidos pelas feições, pelo nome vindo do servidor: o sugerido de cada feição e, na revisão, todos os nós que ela
// cruza (inclusive o segundo de um cruzamento e os dois de um empate, em que o sugerido é nulo). A revisão vem inteira do
// servidor; o limite de 50 é só da tela. Nenhum nó atingido: "Nenhum nó".
function nosAtingidos(previa) {
  const sugeridos = (previa.nos_sugeridos || []).filter((no) => no !== null);
  const cruzados = (previa.revisao || []).flatMap((item) => item.areas.map((area) => area.no));
  const ids = new Set([...sugeridos, ...cruzados]);
  const nomes = (previa.nos_da_fazenda || []).filter((no) => ids.has(no.no)).map((no) => no.nome);
  return nomes.length > 0 ? nomes.join(', ') : 'Nenhum nó';
}

// Pares rótulo e valor do resumo (telas.md §5). Ausente vira "Sem dados"; nome do envio antigo, "Sem informação".
function linhasDoResumo(previa) {
  const valor = (bruto, ausente = SEM_DADOS) => (bruto === null || bruto === undefined ? ausente : String(bruto));
  const feicoes = previa.tipo ? `${valor(previa.contagem)} · ${rotuloDoServidor(previa.tipo)}` : valor(previa.contagem);
  return [
    ['Arquivo', valor(previa.nome_original, SEM_INFORMACAO)],
    ['Nome da camada', valor(previa.nome_camada, SEM_INFORMACAO)],
    ['Feições', feicoes],
    ['Área somada', formatarArea(previa.area_somada_m2)],
    ['Referência', valor(previa.sistema)],
    ['Dentro da fazenda', SEM_DADOS],
    ['Nós atingidos', nosAtingidos(previa)],
    ['Formato', previa.formato ? rotuloDoServidor(previa.formato) : SEM_DADOS],
    ['Origem do sistema', valor(previa.origem_sistema)],
    ['Transformação', previa.transformacao ? rotuloDoServidor(previa.transformacao) : SEM_DADOS],
  ];
}

function contarNos(nosSugeridos) {
  const semNo = nosSugeridos.filter((no) => no === null).length;
  return { comNo: nosSugeridos.length - semNo, semNo };
}

function textoDosNos(nosSugeridos) {
  const { comNo, semNo } = contarNos(nosSugeridos);
  if (semNo === 0) return `${comNo} feições com nó sugerido.`;
  return `${comNo} feições com nó sugerido e ${semNo} sem nó: ficam na própria fazenda; troque o nó na lista abaixo se quiser.`;
}

// Nó de texto com `textContent`: é o único jeito de pôr texto do arquivo na tela (R21).
function criarNo(documento, marcador, texto) {
  const no = documento.createElement(marcador);
  no.textContent = texto;
  return no;
}

async function buscarJson(url, opcoes = {}) {
  const resposta = await fetch(url, { credentials: 'same-origin', ...opcoes });
  const corpo = await resposta.json().catch(() => ({}));
  return { status: resposta.status, corpo };
}

function tokenCsrf(formulario) {
  return formulario.querySelector('input[name="csrfmiddlewaretoken"]').value;
}

function mostrarAviso(documento, id, texto) {
  const caixa = documento.getElementById(id);
  caixa.querySelector('.ag-aviso-texto').textContent = texto;
  caixa.hidden = false;
}

// Erro do arquivo antes do envio (telas.md §5): tipo, vazio e tamanho. O servidor confere de novo; isto só poupa a viagem.
function erroDoArquivo(arquivo, aceita, limiteBytes) {
  if (!arquivo) return 'Escolha um arquivo para enviar.';
  const extensao = arquivo.name.includes('.') ? arquivo.name.split('.').pop().toLowerCase() : '';
  if (!aceita.split(',').map((item) => item.trim().toLowerCase()).includes(`.${extensao}`)) {
    return `Formato de arquivo não aceito. Envie um destes: ${aceita.replaceAll(',', ', ')}.`;
  }
  if (arquivo.size === 0) return 'O arquivo está vazio. Escolha outro arquivo.';
  if (arquivo.size > limiteBytes) return 'O arquivo é grande demais. Reduza o arquivo e envie de novo.';
  return null;
}

function esconderAviso(documento, id) {
  documento.getElementById(id).hidden = true;
}

// Botão ocupado: o giro (`ag-giro`, o mesmo do botão do servidor) troca o ícone e o botão fica desabilitado. Só nós, sem innerHTML.
const ICONE_GUARDADO = new WeakMap();
function marcarOcupado(documento, botao, ocupado) {
  botao.disabled = ocupado;
  if (ocupado) botao.setAttribute('aria-busy', 'true');
  else botao.removeAttribute('aria-busy');
  const giro = botao.querySelector('.ag-giro');
  if (ocupado) {
    if (giro) return;
    const giroNovo = documento.createElement('span');
    giroNovo.className = 'ag-giro';
    giroNovo.setAttribute('aria-hidden', 'true');
    const icone = botao.querySelector('svg');
    if (icone) { ICONE_GUARDADO.set(botao, icone); icone.replaceWith(giroNovo); } else botao.prepend(giroNovo);
    return;
  }
  if (!giro) return;
  const icone = ICONE_GUARDADO.get(botao);
  if (icone) giro.replaceWith(icone); else giro.remove();
}

// Mostra o arquivo escolhido no lugar da zona, com "Remover arquivo" (telas.md §5). Texto do arquivo só por textContent (R21).
function mostrarArquivo(documento, arquivo) {
  documento.getElementById('zona-envio').hidden = true;
  documento.getElementById('arquivo-nome').textContent = arquivo.name;
  documento.getElementById('arquivo-escolhido').hidden = false;
  documento.getElementById('enviar').disabled = enviando(documento);
}

// Envio em andamento (POST até a resposta): o arquivo não muda nem some. `formulario.dataset.enviando` é a marca (`travarEnvio`).
function enviando(documento) {
  return documento.getElementById('formulario-envio').dataset.enviando === 'true';
}

// Trava ou libera o envio: o botão ocupado, o campo de arquivo e o Remover. Liberar sem arquivo novo volta ao estado de antes.
function travarEnvio(documento, botao, travado) {
  documento.getElementById('formulario-envio').dataset.enviando = travado ? 'true' : '';
  documento.getElementById('campo_arquivo').disabled = travado;
  documento.getElementById('remover-arquivo').disabled = travado;
  marcarOcupado(documento, botao, travado);
}

function limparArquivo(documento) {
  if (enviando(documento)) return;
  documento.getElementById('campo_arquivo').value = '';
  documento.getElementById('arquivo-escolhido').hidden = true;
  documento.getElementById('zona-envio').hidden = false;
  documento.getElementById('enviar').disabled = true;
}

// Escolha do arquivo, por clique, por arraste ou por teclado: valida, mostra o arquivo ou o erro. Cancelar a janela não erra.
function escolherArquivo(documento, secao) {
  if (enviando(documento)) return;
  const arquivo = documento.getElementById('campo_arquivo').files[0];
  esconderAviso(documento, 'aviso-envio');
  if (!arquivo) return limparArquivo(documento);
  const erro = erroDoArquivo(arquivo, secao.dataset.aceita, Number(secao.dataset.limiteBytes));
  if (erro) {
    limparArquivo(documento);
    return mostrarAviso(documento, 'aviso-envio', erro);
  }
  return mostrarArquivo(documento, arquivo);
}

function iniciarZona(documento, secao) {
  const zona = documento.querySelector('#zona-envio .ag-envio');
  const campo = documento.getElementById('campo_arquivo');
  zona.addEventListener('dragover', (evento) => { evento.preventDefault(); zona.dataset.arrastando = ''; });
  zona.addEventListener('dragleave', () => { delete zona.dataset.arrastando; });
  zona.addEventListener('drop', (evento) => {
    evento.preventDefault();
    delete zona.dataset.arrastando;
    if (!evento.dataTransfer.files.length || enviando(documento)) return;
    campo.files = evento.dataTransfer.files;
    escolherArquivo(documento, secao);
  });
  // Enter e Espaço abrem a janela de escolha (a zona é um rótulo do campo de arquivo, que fica só no leitor de tela)
  campo.addEventListener('keydown', (evento) => {
    if (evento.key !== 'Enter' && evento.key !== ' ') return;
    evento.preventDefault();
    campo.click();
  });
  campo.addEventListener('change', () => escolherArquivo(documento, secao));
  documento.getElementById('remover-arquivo').addEventListener('click', () => limparArquivo(documento));
}

function iniciarEnvio(documento, secao) {
  iniciarZona(documento, secao);
  const formulario = documento.getElementById('formulario-envio');
  const botao = documento.getElementById('enviar');
  formulario.addEventListener('submit', async (evento) => {
    evento.preventDefault();
    if (enviando(documento)) return;  // Enter no campo de texto dispara a submissão mesmo com o botão travado: a segunda é ignorada
    const arquivo = documento.getElementById('campo_arquivo').files[0];
    const erro = erroDoArquivo(arquivo, secao.dataset.aceita, Number(secao.dataset.limiteBytes));
    esconderAviso(documento, 'aviso-envio');
    if (erro) return mostrarAviso(documento, 'aviso-envio', erro);
    travarEnvio(documento, botao, true);
    let redirecionou = false;
    try {
      const corpo = new FormData();
      corpo.append('arquivo', arquivo);
      corpo.append('nome_camada', documento.getElementById('campo_nome_camada').value);
      // Contexto da janela do estudo (014 R7): `data-estudo`/`data-camada-esperada` vazios = envio solto.
      if (secao.dataset.estudo) corpo.append('estudo_id', secao.dataset.estudo);
      if (secao.dataset.camadaEsperada) corpo.append('camada_esperada_id', secao.dataset.camadaEsperada);
      // Camada publicada que a linha do checklist levou (014 R7): o servidor confere de novo antes de gravar.
      if (secao.dataset.camada) corpo.append('camada_id', secao.dataset.camada);
      const { status, corpo: dados } = await buscarJson(secao.dataset.apiCriar, {
        method: 'POST', body: corpo, headers: { 'X-CSRFToken': tokenCsrf(formulario) },
      });
      if (status === 201) {
        redirecionou = true;
        return globalThis.location.assign(urlDoEnvio(secao.dataset.urlPrevia, dados.envio_id));
      }
      mostrarAviso(documento, 'aviso-envio', mensagemDoErro(status, dados));
    } catch {
      mostrarAviso(documento, 'aviso-envio', 'Sem conexão com o servidor. Tente de novo.');
    } finally {
      if (!redirecionou) travarEnvio(documento, botao, false);
    }
  });
}

// Lê a prévia pela API. Falha de rede vira erro na tela, não promise sem tratamento; o aviso de carregamento sai nos dois casos.
async function carregarPrevia(documento, secao, idCarregando) {
  try {
    const { status, corpo } = await buscarJson(secao.dataset.apiPrevia);
    documento.getElementById(idCarregando).hidden = true;
    if (status !== 200) return { previa: null, erro: mensagemDoErro(status, corpo) };
    return { previa: corpo, erro: null };
  } catch {
    documento.getElementById(idCarregando).hidden = true;
    return { previa: null, erro: 'Sem conexão com o servidor. Recarregue a página.' };
  }
}

function plural(quantidade, singular, pluralForma) {
  return `${quantidade} ${quantidade === 1 ? singular : pluralForma}`;
}

// Uma coluna do arquivo: nome em mono, tipo derivado e quantidade preenchida. Tipo ausente (sem valor) vira "Sem dados".
function linhaDaColuna(documento, coluna) {
  const li = documento.createElement('li');
  const nome = criarNo(documento, 'span', coluna.nome);
  nome.className = 'ag-mono';
  li.append(nome, criarNo(documento, 'span', coluna.tipo ? rotuloDoServidor(coluna.tipo) : SEM_DADOS), criarNo(documento, 'span', plural(coluna.preenchidas, 'preenchida', 'preenchidas')));
  return li;
}

function desenharPrevia(documento, previa) {
  const resumo = documento.getElementById('previa-resumo');
  resumo.replaceChildren(...linhasDoResumo(previa).flatMap(([rotulo, valor]) => [
    criarNo(documento, 'dt', rotulo), criarNo(documento, 'dd', valor),
  ]));
  const avisos = previa.avisos || [];
  documento.getElementById('previa-avisos-bloco').hidden = avisos.length === 0;
  documento.getElementById('previa-avisos-titulo').textContent = plural(avisos.length, 'aviso de leitura', 'avisos de leitura');
  documento.getElementById('previa-avisos').replaceChildren(...avisos.map((aviso) => criarNo(documento, 'li', aviso)));
  const colunas = previa.colunas_detalhe || [];
  documento.getElementById('previa-colunas-total').textContent = plural(colunas.length, 'coluna', 'colunas');
  documento.getElementById('previa-colunas').replaceChildren(...colunas.map((coluna) => linhaDaColuna(documento, coluna)));
  documento.getElementById('previa-nos').textContent = textoDosNos(previa.nos_sugeridos);
  documento.getElementById('previa-conteudo').hidden = false;
}

async function iniciarPrevia(documento, secao) {
  const { previa, erro } = await carregarPrevia(documento, secao, 'previa-carregando');
  if (erro) return mostrarAviso(documento, 'previa-erro', erro);
  desenharPrevia(documento, previa);
}

function marcarOcultos(documento, colunas) {
  const fieldset = documento.getElementById('campo-ocultos');
  colunas.forEach((coluna, indice) => {
    const rotulo = documento.createElement('label');
    rotulo.className = 'ag-caixa';
    const caixa = documento.createElement('input');
    caixa.type = 'checkbox';
    caixa.name = 'ocultos';
    caixa.value = coluna;
    caixa.id = `oculto_${indice}`;
    rotulo.append(caixa, ` ${coluna}`);
    fieldset.append(rotulo);
  });
}

// `temAtual`: há divisão no item, mesmo que o nome não venha (coluna que a pessoa não lê, 017 R34): "Manter" fica, sem nome.
function preencherDivisao(documento, colunas, atual = '', temAtual = Boolean(atual)) {
  const seletor = documento.getElementById('campo_coluna_no');
  if (!seletor) return;
  const opcoes = [];
  if (temAtual) opcoes.push({ valor: MANTER_DIVISAO, rotulo: atual ? `Manter divisão atual (${atual})` : 'Manter divisão atual' });
  opcoes.push({ valor: '', rotulo: 'Sem divisão por coluna' });
  colunas.forEach((coluna) => opcoes.push({ valor: PREFIXO_COLUNA + coluna, rotulo: coluna }));
  seletor.replaceChildren(...opcoes.map(({ valor, rotulo }) => {
    const opcao = documento.createElement('option');
    opcao.value = valor;
    opcao.textContent = rotulo;
    return opcao;
  }));
  seletor.value = temAtual ? MANTER_DIVISAO : '';
}

// Divisão atual do item de trabalho da camada existente escolhida; sem item (camada nova ou retirada), sem divisão.
// `coluna_no` vem vazia quando a pessoa não lê a coluna; `tem_divisao` diz se há divisão mesmo assim.
function atualizarDivisao(documento, colunas, porEstudo, estudoId, camadaId) {
  const camada = camadaPorId(porEstudo, estudoId, camadaId);
  preencherDivisao(documento, colunas, camada?.coluna_no ? String(camada.coluna_no) : '', Boolean(camada?.tem_divisao));
}

// Limite da fazenda (T5.3): em reenvio com item, "Manter" (padrão) omite a chave; camada nova não tem "Manter".
// O campo só aparece em polígono (previa.tipo); em ponto ou linha fica desabilitado e o corpo não leva `limite`.
function preencherLimite(documento, temItem, atual, visivel) {
  const seletor = documento.getElementById('campo_limite');
  if (!seletor) return;
  const opcoes = [];
  if (temItem) opcoes.push({ valor: MANTER_LIMITE, rotulo: `Manter limite atual${atual ? ' (marcado)' : ''}` });
  opcoes.push({ valor: '', rotulo: 'Sem limite' }, { valor: 'sim', rotulo: 'Marcar como limite' });
  seletor.replaceChildren(...opcoes.map(({ valor, rotulo }) => {
    const opcao = documento.createElement('option');
    opcao.value = valor;
    opcao.textContent = rotulo;
    return opcao;
  }));
  seletor.value = temItem ? MANTER_LIMITE : '';
  const campo = seletor.closest?.('.ag-campo');
  if (campo) campo.hidden = !visivel;
  seletor.disabled = !visivel;
}

// Coluna de cultura (T5.3): reenvio com item abre em "Manter" (omite a chave); "Sem coluna" manda null; coluna X manda
// o texto. O habilitar/desabilitar segue a divisão efetiva, não a escolha antiga.
function preencherCultura(documento, colunas, temItem, atual) {
  const seletor = documento.getElementById('campo_coluna_cultura');
  if (!seletor) return;
  const opcoes = [];
  if (temItem) {
    const complemento = atual ? ' (' + atual + ')' : '';
    opcoes.push({ valor: MANTER_CULTURA, rotulo: `Manter coluna de cultura atual${complemento}` });
  }
  opcoes.push({ valor: '', rotulo: 'Sem coluna de cultura' });
  colunas.forEach((coluna) => opcoes.push({ valor: PREFIXO_COLUNA + coluna, rotulo: coluna }));
  seletor.replaceChildren(...opcoes.map(({ valor, rotulo }) => {
    const opcao = documento.createElement('option');
    opcao.value = valor;
    opcao.textContent = rotulo;
    return opcao;
  }));
  seletor.value = temItem ? MANTER_CULTURA : '';
}

// A cultura só vale no item que é divisão: com "Sem divisão" o select desabilita e o corpo omite a chave.
function atualizarHabilitacaoCultura(documento, porEstudo, estudoId, camadaId) {
  const seletorCultura = documento.getElementById('campo_coluna_cultura');
  if (!seletorCultura) return;
  const seletorDivisao = documento.getElementById('campo_coluna_no');
  const camada = camadaPorId(porEstudo, estudoId, camadaId);
  const bruto = seletorDivisao?.value ?? '';
  const divisaoEfetiva = bruto === MANTER_DIVISAO ? Boolean(camada?.tem_divisao) : bruto.startsWith(PREFIXO_COLUNA);
  seletorCultura.disabled = !divisaoEfetiva;
}

function lerCampos(documento) {
  const valor = (id) => documento.getElementById(id).value;
  const colunaBruta = valor('campo_coluna_no');
  const culturaBruta = documento.getElementById('campo_coluna_cultura')?.value ?? '';
  const limiteBruto = documento.getElementById('campo_limite')?.value ?? '';
  return {
    estudo_id: valor('campo_estudo_id'), camada_id: valor('campo_camada_id'), camada_esperada_id: valor('campo_camada_esperada'),
    nome: valor('campo_nome'), tema: valor('campo_tema'), origem: valor('campo_origem'),
    // `manter_divisao` separa o comando "Manter" de uma coluna real `__manter__`; o prefixo das colunas é retirado aqui.
    coluna_no: colunaBruta.startsWith(PREFIXO_COLUNA) ? colunaBruta.slice(PREFIXO_COLUNA.length) : colunaBruta,
    manter_divisao: colunaBruta === MANTER_DIVISAO,
    // Limite e cultura seguem o mesmo molde. Campo desabilitado (não-polígono, sem divisão) omite a chave, para o
    // servidor herdar a marca anterior sem uma remoção acidental (T5.3).
    limite: limiteBruto,
    manter_limite: documento.getElementById('campo_limite')?.disabled || limiteBruto === MANTER_LIMITE,
    coluna_cultura: culturaBruta.startsWith(PREFIXO_COLUNA) ? culturaBruta.slice(PREFIXO_COLUNA.length) : culturaBruta,
    manter_cultura: documento.getElementById('campo_coluna_cultura')?.disabled || culturaBruta === MANTER_CULTURA,
    ocultos: [...documento.querySelectorAll('input[name="ocultos"]:checked')].map((caixa) => caixa.value),
    sistema_confirmado: documento.getElementById('campo_sistema_confirmado').checked,
  };
}

// Some com o aviso de erro de uma tentativa anterior.
function esconderAvisosDePublicacao(documento) {
  documento.getElementById('publicacao-erro').hidden = true;
}

// Tela final (telas.md §5): sai o formulário e as etapas da publicação, entra "Camada publicada" com o nome por textContent.
// L6: "Voltar ao estudo" aponta para o estudo escolhido no select, não só para o do envio.
function mostrarFinal(documento, nome, urlEstudo) {
  documento.getElementById('publicacao-passos').hidden = true;
  documento.getElementById('formulario-publicacao').hidden = true;
  documento.getElementById('final-nome').textContent = nome;
  const voltar = documento.getElementById('final-estudo');
  if (voltar) {
    if (urlEstudo) {
      voltar.href = urlEstudo;
      voltar.hidden = false;
    } else {
      voltar.hidden = true;
    }
  }
  documento.getElementById('publicacao-final').hidden = false;
}

// 201 vai para a tela final; qualquer outro status é o erro da tentativa.
function resultadoDaPublicacao(documento, status, corpo, nome, urlEstudo) {
  esconderAvisosDePublicacao(documento);
  if (status === 201) return mostrarFinal(documento, nome, urlEstudo);
  return mostrarAviso(documento, 'publicacao-erro', mensagemDoErro(status, corpo));
}

// Feições em empate sem escolha: a publicação não sai (R7). Conta só o que falta; o servidor recusa o mesmo caso.
function pendenciasDeEscolha(documento) {
  return [...documento.querySelectorAll('#revisao-nos select[data-empate="true"]')].filter((seletor) => seletor.value === '').length;
}

// Texto que bloqueia a publicação no cliente (antes da API), ou null. O servidor recusa o mesmo caso (R7).
function avisoDeBloqueio(documento) {
  return pendenciasDeEscolha(documento) > 0 ? 'Escolha o nó das feições em empate antes de publicar.' : null;
}

// Um item da revisão: o rótulo aponta ao select pelo `for`/`id`, para o leitor de tela anunciar o nome do campo.
function montarItemDeRevisao(documento, item, nosDaFazenda) {
  const campo = documento.createElement('div');  // o mesmo molde dos outros campos da tela (componentes/campo.html)
  campo.className = 'ag-campo';
  const seletor = documento.createElement('select');
  seletor.className = 'ag-controle';
  seletor.id = `revisao_no_${item.indice}`;
  seletor.dataset.indice = String(item.indice);
  const empate = item.motivo === 'empate';
  seletor.dataset.empate = String(empate);
  if (empate) { // sem sugestão: a pessoa escolhe; "Escolha o nó" fica pré-selecionado e não pode ser escolhido de novo
    const escolha = documento.createElement('option');
    escolha.value = '';
    escolha.textContent = ROTULO_ESCOLHA_NO;
    escolha.disabled = true;
    seletor.append(escolha);
  }
  for (const opcao of opcoesDeNo(nosDaFazenda)) {
    const elemento = documento.createElement('option');
    elemento.value = opcao.valor;
    elemento.textContent = opcao.rotulo;
    seletor.append(elemento);
  }
  seletor.value = empate || item.sugerido === null ? '' : String(item.sugerido);
  const rotulo = criarNo(documento, 'label', rotuloDaRevisao(item));
  rotulo.className = 'ag-rotulo';
  rotulo.htmlFor = seletor.id;
  campo.append(rotulo, seletor);
  return campo;
}

// Lista de revisão: um select por feição, com a sugestão como valor inicial. Acima do limite, só o aviso.
function montarRevisao(documento, previa) {
  const lista = documento.getElementById('revisao-nos');
  if (!previa.revisao || previa.revisao.length === 0) return;
  documento.getElementById('revisao-bloco').hidden = false;
  if (previa.revisao.length > LIMITE_DE_ITENS_DE_REVISAO) {
    const aviso = documento.getElementById('revisao-aviso');
    aviso.textContent = `Há ${previa.revisao.length} feições para revisar: acima de ${LIMITE_DE_ITENS_DE_REVISAO}, use a divisão por coluna.`;
    aviso.hidden = false;
    return;
  }
  lista.replaceChildren(...previa.revisao.map((item) => montarItemDeRevisao(documento, item, previa.nos_da_fazenda || [])));
}

// Escolhas da pessoa: `{indice: no ou null}`. Só as feições da revisão entram; o resto vai pela sugestão da prévia.
function lerEscolhasDeNo(documento) {
  return Object.fromEntries([...documento.querySelectorAll('#revisao-nos select')].map((seletor) => [
    Number(seletor.dataset.indice), seletor.value === '' ? null : Number(seletor.value),
  ]));
}

async function iniciarConfirmacao(documento, secao) {
  const { previa, erro } = await carregarPrevia(documento, secao, 'publicacao-carregando');
  if (erro) return mostrarAviso(documento, 'publicacao-erro', erro);
  marcarOcultos(documento, previa.colunas);
  montarRevisao(documento, previa);
  // Estudo escolhido, camada esperada e camada existente (R7/L4): as listas seguem o estudo; a seleção inicial vem do servidor.
  const porEstudo = camadasPorEstudo(secao);
  const seletorEstudo = documento.getElementById('campo_estudo_id');
  const seletorCamada = documento.getElementById('campo_camada_esperada');
  const seletorCamadaId = documento.getElementById('campo_camada_id');
  const campoNome = documento.getElementById('campo_nome');
  iniciarNomeDaPessoa(documento, secao);
  // A camada do link deixou de valer: nada de pré-selecionar outra; o aviso do servidor já pede a nova escolha.
  const camadaDoLinkInvalida = secao.dataset.camadaInvalida === 'true';
  preencherCamadasEsperadas(documento, porEstudo, seletorEstudo.value, seletorCamada.value);
  preencherTemaDoEstudo(documento, porEstudo, seletorEstudo.value);
  preencherCamadasDoEstudo(documento, porEstudo, seletorEstudo.value, camadaDoLinkInvalida ? '' : seletorCamadaId?.value,
    seletorCamada.value, !camadaDoLinkInvalida);
  preencherNomeDaCamada(documento, porEstudo, seletorEstudo.value, seletorCamadaId?.value);
  // Reconstrói as marcas só quando a camada muda: mudar apenas o vínculo preserva a escolha (inclusive "Sem
  // divisão"), em vez de voltar para "Manter" e restaurar a divisão que a pessoa retirou (achado de revisão).
  let camadaDasMarcas;
  const sincronizarMarcas = () => {
    const camadaId = seletorCamadaId?.value ?? '';
    const camada = camadaPorId(porEstudo, seletorEstudo.value, camadaId);
    if (camadaId !== camadaDasMarcas) {
      camadaDasMarcas = camadaId;
      atualizarDivisao(documento, previa.colunas, porEstudo, seletorEstudo.value, camadaId);
      preencherLimite(documento, Boolean(camada?.tem_item), Boolean(camada?.limite), previa.tipo === 'poligono');
      preencherCultura(documento, previa.colunas || [], Boolean(camada?.tem_item), camada?.coluna_cultura ?? '');
    }
    atualizarHabilitacaoCultura(documento, porEstudo, seletorEstudo.value, camadaId);
  };
  sincronizarMarcas();
  // A coluna de cultura só fica habilitada com divisão efetiva: mudar a divisão liga ou desliga o select (T5.3).
  documento.getElementById('campo_coluna_no')?.addEventListener('change', () => {
    atualizarHabilitacaoCultura(documento, porEstudo, seletorEstudo.value, seletorCamadaId?.value ?? '');
  });
  // Só o texto digitado em "Nova camada" é o nome da pessoa: com camada existente escolhida, o campo é o nome dela.
  campoNome?.addEventListener('input', () => {
    if (!seletorCamadaId || seletorCamadaId.value === '') guardarNomeDaPessoa(documento, campoNome.value);
  });
  seletorEstudo.addEventListener('change', () => {
    guardarCamadaExplicita(documento, '');
    preencherCamadasEsperadas(documento, porEstudo, seletorEstudo.value, '');
    preencherTemaDoEstudo(documento, porEstudo, seletorEstudo.value);
    preencherCamadasDoEstudo(documento, porEstudo, seletorEstudo.value, '', '');
    preencherNomeDaCamada(documento, porEstudo, seletorEstudo.value, seletorCamadaId?.value);
    sincronizarMarcas();
  });
  seletorCamada.addEventListener('change', () => {
    // Camada esperada com camada própria seleciona a dela; sem camada própria, a camada escolhida à mão continua
    // (mudar para "Não prevista" desvincula sem voltar para "Nova camada"). A busca automática só preenche o que falta.
    const casada = camadaDaEsperada(porEstudo, seletorEstudo.value, seletorCamada.value);
    const selecionada = casada ? String(casada.valor) : camadaExplicita(documento);
    preencherCamadasDoEstudo(documento, porEstudo, seletorEstudo.value, selecionada, seletorCamada.value);
    preencherNomeDaCamada(documento, porEstudo, seletorEstudo.value, seletorCamadaId?.value);
    sincronizarMarcas();
  });
  seletorCamadaId?.addEventListener('change', () => {
    guardarCamadaExplicita(documento, seletorCamadaId.value);
    const camada = camadaPorId(porEstudo, seletorEstudo.value, seletorCamadaId.value);
    if (camada && camada.camada_esperada !== null && camada.camada_esperada !== undefined) {
      const opcao = [...(seletorCamada.options || [])].find((item) => String(item.value) === String(camada.camada_esperada));
      if (opcao) seletorCamada.value = String(camada.camada_esperada);
    }
    preencherNomeDaCamada(documento, porEstudo, seletorEstudo.value, seletorCamadaId.value);
    sincronizarMarcas();
  });
  const formulario = documento.getElementById('formulario-publicacao');
  formulario.hidden = false;
  const botao = documento.getElementById('publicar');
  formulario.addEventListener('submit', async (evento) => {
    evento.preventDefault();
    esconderAvisosDePublicacao(documento); // aviso de uma tentativa anterior não fica na tela
    const bloqueio = avisoDeBloqueio(documento);
    if (bloqueio) return mostrarAviso(documento, 'publicacao-erro', bloqueio);
    marcarOcupado(documento, botao, true);
    const campos = lerCampos(documento);
    try {
      const { status, corpo } = await buscarJson(secao.dataset.apiPublicar, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': tokenCsrf(formulario) },
        body: JSON.stringify(montarPublicacao({ ...campos, escolhas: lerEscolhasDeNo(documento) }, previa)),
      });
      // L6: a URL usa o estudo capturado antes do POST; trocar o select durante a espera não muda o destino.
      resultadoDaPublicacao(documento, status, corpo, campos.nome, porEstudo[String(campos.estudo_id)]?.url);
    } catch {
      mostrarAviso(documento, 'publicacao-erro', 'Sem conexão com o servidor. A publicação pode não ter sido feita; confira antes de tentar de novo.');
    }
    marcarOcupado(documento, botao, false);
  });
}

// Falha que escapa do fluxo (DOM fora do molde, resposta de forma inesperada) vira aviso na tela, nunca promise sem tratamento.
function tratarFalha(promessa, documento, idAviso) {
  return promessa.catch(() => mostrarAviso(documento, idAviso, 'Não foi possível concluir. Tente de novo.'));
}

function iniciar(documento) {
  const secao = documento.querySelector('[data-camadas]');
  if (!secao) return;
  if (secao.dataset.camadas === 'envio') iniciarEnvio(documento, secao);
  if (secao.dataset.camadas === 'previa') tratarFalha(iniciarPrevia(documento, secao), documento, 'previa-erro');
  if (secao.dataset.camadas === 'confirmacao') tratarFalha(iniciarConfirmacao(documento, secao), documento, 'publicacao-erro');
}

if (typeof document !== 'undefined') iniciar(document);
if (typeof module !== 'undefined') {
  module.exports = { iniciarEnvio, rotuloDoServidor, mensagemDoErro, urlDoEnvio, montarPublicacao, MANTER_DIVISAO, MANTER_LIMITE, MANTER_CULTURA, linhasDoResumo, contarNos, textoDosNos, criarNo, tratarFalha, resultadoDaPublicacao, esconderAvisosDePublicacao, montarItemDeRevisao, montarNos, opcoesDeNo, rotuloDaRevisao, pendenciasDeEscolha, avisoDeBloqueio, LIMITE_DE_ITENS_DE_REVISAO, erroDoArquivo, formatarArea, nosAtingidos, marcarOcupado, mostrarFinal, linhaDaColuna, camadasPorEstudo, preencherCamadasEsperadas, preencherTemaDoEstudo, camadasDoEstudo, camadaDaEsperada,
  preencherCamadasDoEstudo, preencherNomeDaCamada, camadaPorId, guardarNomeDaPessoa, nomeDaPessoa, iniciarNomeDaPessoa, iniciarConfirmacao, preencherLimite, preencherCultura, atualizarHabilitacaoCultura,
  preencherDivisao, atualizarDivisao };
}
