// Casca autenticada (spec 012, R15, R17, R32 e R33): gaveta abaixo de 64rem, seletor de escopo, sino e busca do topo.
// Sem JS, o menu fica no <details> e o sino e a busca ficam escondidos. Esc fecha o que estiver aberto (seletor, sino,
// resultados, gaveta) e devolve o foco ao controle que abriu. O sino e a busca trazem fragmento HTML do servidor, nunca
// página inteira: resposta recusada (erro, ou redirecionamento para o login) vira erro na tela. A casca não tem script
// inline: tudo vem deste arquivo, com nonce.

// Espera da busca depois da última tecla (spec 012, R33): evita uma consulta por letra.
const ESPERA_DA_BUSCA_MS = 200;

// Campo de texto ou área editável: a tecla `/` não tira do que a pessoa digita.
function editavel(alvo) {
  const etiqueta = String(alvo?.tagName || '').toLowerCase();
  return ['input', 'textarea', 'select'].includes(etiqueta) || alvo?.isContentEditable === true;
}

// Dentro de um bloco (sino ou busca) quando o clique cai nele ou num filho.
const dentro = (alvo, seletor) => Boolean(alvo?.closest?.(seletor));

// Puxa um fragmento para `alvo`. Só o pedido mais recente escreve: o anterior é cancelado e uma resposta que chega tarde
// não sobrescreve. `erro` aparece quando a resposta não é 2xx ou foi redirecionada (sessão expirada).
function criarCarregamento(buscarNaRede, alvo, erro, esqueleto) {
  let pedidoAtual = null;
  const cancelar = () => {
    pedidoAtual?.abort();
    pedidoAtual = null;
  };
  return {
    cancelar,
    async carregar(url) {
      if (!alvo) return;
      cancelar();
      const pedido = new AbortController();
      pedidoAtual = pedido;
      alvo.innerHTML = esqueleto;
      if (erro) erro.hidden = true;
      try {
        const resposta = await buscarNaRede(url, { credentials: 'same-origin', signal: pedido.signal, headers: { Accept: 'text/html' } });
        if (!resposta.ok || resposta.redirected) throw new Error('resposta recusada');
        const html = await resposta.text();
        if (pedidoAtual !== pedido) return;
        alvo.innerHTML = html;
      } catch {
        if (pedidoAtual !== pedido) return;
        alvo.innerHTML = '';
        if (erro) erro.hidden = false;
      }
    },
  };
}

function iniciarCasca(documento, dependencias = {}) {
  const casca = documento.querySelector('.ag-casca');
  if (!casca) return null;
  casca.dataset.js = '';
  const buscarNaRede = dependencias.fetch ?? globalThis.fetch;
  const agendar = dependencias.setTimeout ?? globalThis.setTimeout;
  const cancelarAgendado = dependencias.clearTimeout ?? globalThis.clearTimeout;

  const abrirMenu = casca.querySelector('[data-abrir-menu]');
  const fundo = casca.querySelector('[data-gaveta-fundo]');
  const sidebar = casca.querySelector('.ag-sidebar');
  const botaoEscopo = casca.querySelector('[data-escopo-abrir]');
  const listaEscopo = casca.querySelector('[data-escopo-lista]');
  const sino = casca.querySelector('[data-sino-abrir]');
  const painelSino = casca.querySelector('[data-sino-painel]');
  const conteudoSino = casca.querySelector('[data-sino-conteudo]');
  const erroSino = casca.querySelector('[data-sino-erro]');
  const busca = casca.querySelector('[data-busca]');
  const campoBusca = casca.querySelector('[data-busca-campo]');
  const resultados = casca.querySelector('[data-busca-resultados]');
  const conteudoBusca = casca.querySelector('[data-busca-conteudo]');
  const erroBusca = casca.querySelector('[data-busca-erro]');
  for (const no of [abrirMenu, botaoEscopo, sino, busca]) if (no) no.hidden = false;
  const resumo = casca.querySelector('.ag-sidebar-resumo');
  if (resumo) resumo.hidden = true; // com JS, a gaveta substitui o resumo do <details>

  const gavetaAberta = () => 'gaveta' in casca.dataset;
  const fecharGaveta = (devolverFoco) => {
    delete casca.dataset.gaveta;
    if (abrirMenu) abrirMenu.setAttribute('aria-expanded', 'false');
    if (devolverFoco && abrirMenu) abrirMenu.focus();
  };
  const abrirGaveta = () => {
    casca.dataset.gaveta = '';
    if (abrirMenu) abrirMenu.setAttribute('aria-expanded', 'true');
    // O seletor de escopo também tem links, escondidos até abrir: o foco vai ao primeiro item do menu, que é visível.
    sidebar?.querySelector('.ag-nav-principal a')?.focus();
  };
  const escopoAberto = () => listaEscopo && !listaEscopo.hidden;
  const fecharEscopo = (devolverFoco) => {
    if (listaEscopo) listaEscopo.hidden = true;
    if (botaoEscopo) botaoEscopo.setAttribute('aria-expanded', 'false');
    if (devolverFoco && botaoEscopo) botaoEscopo.focus();
  };

  if (abrirMenu) abrirMenu.addEventListener('click', () => (gavetaAberta() ? fecharGaveta(true) : abrirGaveta()));
  if (fundo) fundo.addEventListener('click', () => fecharGaveta(true));
  // Escolher um item fecha a gaveta; o foco segue para a página nova, não para o botão.
  if (sidebar) sidebar.addEventListener('click', (evento) => {
    if (evento.target?.closest?.('a')) fecharGaveta(false);
  });
  if (botaoEscopo) botaoEscopo.addEventListener('click', () => {
    const abrir = !escopoAberto();
    listaEscopo.hidden = !abrir;
    botaoEscopo.setAttribute('aria-expanded', String(abrir));
  });

  // Sino (R32): painel com convites e camadas aguardando publicação; cada abertura busca de novo.
  const carregarSino = criarCarregamento(buscarNaRede, conteudoSino, erroSino, conteudoSino?.innerHTML ?? '');
  const sinoAberto = () => Boolean(painelSino) && !painelSino.hidden;
  const fecharSino = (devolverFoco) => {
    carregarSino.cancelar();
    if (painelSino) painelSino.hidden = true;
    if (sino) sino.setAttribute('aria-expanded', 'false');
    if (devolverFoco && sino) sino.focus();
  };
  if (sino) sino.addEventListener('click', () => {
    if (sinoAberto()) return fecharSino(true);
    painelSino.hidden = false;
    sino.setAttribute('aria-expanded', 'true');
    void carregarSino.carregar('/sino/');
  });

  // Busca do topo (R33): tecla `/` foca o campo; a consulta espera a última tecla e cancela a anterior.
  const carregarBusca = criarCarregamento(buscarNaRede, conteudoBusca, erroBusca, conteudoBusca?.innerHTML ?? '');
  let temporizadorDaBusca = null;
  const buscaAberta = () => Boolean(resultados) && !resultados.hidden;
  const buscaDisponivel = () => Boolean(busca && campoBusca) && !busca.hidden && campoBusca.offsetParent !== null;
  const fecharBusca = (devolverFoco) => {
    cancelarAgendado(temporizadorDaBusca);
    temporizadorDaBusca = null;
    carregarBusca.cancelar();
    if (resultados) resultados.hidden = true;
    if (devolverFoco && campoBusca) campoBusca.focus();
  };
  // Busca ainda no prazo (temporizador pendente): os resultados estão escondidos, mas clique fora e Esc já a cancelam.
  const buscaAtiva = () => buscaAberta() || temporizadorDaBusca !== null;
  const consultarBusca = () => {
    temporizadorDaBusca = null;
    const texto = campoBusca.value.trim();
    if (!texto) return fecharBusca(false);
    resultados.hidden = false;
    void carregarBusca.carregar(`/busca/?q=${encodeURIComponent(texto)}`);
  };
  if (campoBusca) campoBusca.addEventListener('input', () => {
    cancelarAgendado(temporizadorDaBusca);
    temporizadorDaBusca = agendar(consultarBusca, ESPERA_DA_BUSCA_MS);
  });

  // Clique fora fecha o sino e os resultados; clique dentro deixa como está.
  documento.addEventListener('click', (evento) => {
    if (sinoAberto() && !dentro(evento.target, '[data-sino-caixa]')) fecharSino(false);
    if (buscaAtiva() && !dentro(evento.target, '[data-busca]')) fecharBusca(false);
  });
  documento.addEventListener('keydown', (evento) => {
    if (evento.key === '/' && !evento.ctrlKey && !evento.metaKey && !evento.altKey && !editavel(evento.target) && buscaDisponivel()) {
      evento.preventDefault();
      campoBusca.focus();
      return;
    }
    if (evento.key !== 'Escape') return;
    if (escopoAberto()) fecharEscopo(true);
    else if (sinoAberto()) fecharSino(true);
    else if (buscaAtiva()) fecharBusca(true);
    else if (gavetaAberta()) fecharGaveta(true);
  });
  return { fecharGaveta, fecharEscopo, gavetaAberta, escopoAberto, fecharSino, sinoAberto, fecharBusca, buscaAberta };
}

if (typeof module !== 'undefined') module.exports = { iniciarCasca };
if (typeof document !== 'undefined') iniciarCasca(document);
