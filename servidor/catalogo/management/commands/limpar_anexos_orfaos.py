"""Limpa anexos órfãos no Cloudinary (016 T3.3): envio interrompido e asset sem linha. Manutenção manual, sem agendador.

Molde de `limpar_envios_camada.py`: o operador é o Administrador da plataforma, passado por `--operador`.
"""

from django.core.exceptions import PermissionDenied
from django.core.management.base import BaseCommand, CommandError

from catalogo.armazenamento import AnexosDesligados, FalhaDeArmazenamento
from catalogo.documentos import limpar_anexos_orfaos
from identidade.models import Pessoa


class Command(BaseCommand):
    help = 'Limpa anexos órfãos no Cloudinary (envio interrompido e asset sem linha). Rodar com --operador da plataforma.'

    def add_arguments(self, parser):
        parser.add_argument('--operador', type=int, required=True, help='id da pessoa que executa (Administrador da plataforma)')
        parser.add_argument('--idade-minima-segundos', type=int, default=None,
                            help='idade mínima, em segundos, para o órfão ser apagado (padrão: PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS)')

    def handle(self, *args, operador, idade_minima_segundos, **opcoes):
        if idade_minima_segundos is not None and idade_minima_segundos < 1:
            raise CommandError('--idade-minima-segundos precisa ser maior que zero')
        try:
            quem = Pessoa.objects.get(pk=operador)
        except Pessoa.DoesNotExist as erro:
            raise CommandError('operador não encontrado') from erro
        try:
            por_linha, sem_linha, ignorados = limpar_anexos_orfaos(quem, idade_minima_segundos=idade_minima_segundos)
        except PermissionDenied as erro:
            raise CommandError('operador sem permissão de plataforma') from erro
        except AnexosDesligados as erro:
            raise CommandError(str(erro)) from erro
        except FalhaDeArmazenamento as erro:
            raise CommandError(f'armazenamento indisponível: {erro}') from erro
        self.stdout.write(f'{por_linha} asset(s) de linha pendente/falhou apagado(s); '
                          f'{sem_linha} asset(s) sem linha apagado(s); {ignorados} ignorado(s)')
