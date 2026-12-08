"""Recusa de envio acima do limite antes do parse do multipart (008 R16; 016 R13; T3.8, T4.2).

O nginx recusa antes (`client_max_body_size`, em `servidor/nginx/default.conf`). Este middleware cobre o app sem proxy:
lê só o cabeçalho `Content-Length` da rota de envio, nunca o corpo, e responde 413 com a mesma lista de erros da ingestão.
Sem o cabeçalho, ou com valor que não é número, a requisição segue (quem decide é o Django e a ingestão).

No envio de documento (016 R13), a rota é recusada sem `Content-Length` (`411`): sem o cabeçalho não há teto antes do
parse. O teto é `ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART`; acima, `413`. O arquivo em si é conferido de novo na rota
(o app é a autoridade), e o nginx tem uma `location` própria com o mesmo teto do padrão.

Precedência (016, decisão técnica): a recusa 411/413 prevalece sobre a autorização. O middleware roda antes do
roteamento e só lê `Content-Length`, então não revela se o alvo existe nem se a pessoa pode enviar: a resposta é a mesma
para qualquer caminho que case a regex, com ou sem `subir_documento` (testes em `projeto/testes/test_limite_corpo.py`)."""

import re

from django.conf import settings
from django.http import HttpResponse, JsonResponse

from catalogo.ingestao import LIMITES_PADRAO, MENSAGEM_TAMANHO

FOLGA_MULTIPART = settings.ANEXO_FOLGA_MULTIPART_BYTES  # campos, cabeçalhos e fronteira do multipart (settings: teto do nginx)
ROTA_DE_ENVIO = re.compile(r'^/api/v1/fazendas/\d+/envios$')
# Molde aninhado da fazenda, do estudo e da revisão (016 §Rotas): só as rotas de envio de documento, não as de categoria.
ROTA_DE_DOCUMENTO = re.compile(r'^/empresa/\d+/fazenda/\d+(?:/estudo/\d+(?:/revisao/\d+)?)?/documentos$')
MENSAGEM_SEM_TAMANHO = 'Envio de documento sem tamanho declarado.'
MENSAGEM_DOCUMENTO_GRANDE = 'Arquivo acima do limite de anexo.'


def _tamanho_declarado(requisicao):
    """`Content-Length` inteiro não negativo ou `None` quando ausente/malformado."""
    bruto = requisicao.META.get('CONTENT_LENGTH')
    try:
        tamanho = int(bruto)
    except (TypeError, ValueError):
        return None
    return tamanho if tamanho >= 0 else None


class LimiteDeCorpoDoEnvio:
    def __init__(self, resposta):
        self.resposta = resposta

    def __call__(self, requisicao):
        if requisicao.method == 'POST' and ROTA_DE_DOCUMENTO.match(requisicao.path):
            tamanho = _tamanho_declarado(requisicao)
            if tamanho is None:
                # Sem `Content-Length` o corpo não tem teto antes do parse: a rota de documento recusa (R13).
                return HttpResponse(MENSAGEM_SEM_TAMANHO, status=411)
            if tamanho > settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART:
                return HttpResponse(MENSAGEM_DOCUMENTO_GRANDE, status=413)
        if requisicao.method == 'POST' and ROTA_DE_ENVIO.match(requisicao.path):
            try:
                tamanho = int(requisicao.META.get('CONTENT_LENGTH', 0))
            except (TypeError, ValueError):
                tamanho = 0
            if tamanho > LIMITES_PADRAO.tamanho_bytes + FOLGA_MULTIPART:
                return JsonResponse({'detalhe': 'recusado', 'erros': [MENSAGEM_TAMANHO]}, status=413)
        return self.resposta(requisicao)
