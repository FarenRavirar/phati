import pytest

from particao import escrever_listas, especificacao, selecionar


def _coleta(tamanhos):
    """Coleta sintética: um arquivo por tamanho, com os testes em sequência, como o pytest devolve."""
    return [f'testes/test_arquivo_{n}.py::teste_{i}' for n, tamanho in enumerate(tamanhos) for i in range(tamanho)]


def test_sem_valor_devolve_a_coleta_inteira():
    coleta = _coleta([3, 2])
    assert selecionar(coleta, '') == coleta


def test_especificacao_aceita_i_de_n():
    assert especificacao('2/4') == (2, 4)
    assert especificacao('') is None


@pytest.mark.parametrize('valor', ['0/2', '3/2', '1', 'a/b', '1/0', '-1/2', '1/2/3', ' 1/2'])
def test_especificacao_invalida_falha_alto(valor):
    with pytest.raises(ValueError):
        especificacao(valor)


@pytest.mark.parametrize('tamanhos', [[], [1], [3, 2], [5, 1, 1, 7, 2], [4] * 9])
@pytest.mark.parametrize('total', [1, 2, 3, 4])
def test_uniao_dos_shards_e_a_coleta_sem_repetir_nem_perder(tamanhos, total):
    coleta = _coleta(tamanhos)
    fatias = [selecionar(coleta, f'{i}/{total}') for i in range(1, total + 1)]
    assert sorted(sum(fatias, [])) == sorted(coleta)
    assert len(sum(fatias, [])) == len(coleta)


def test_arquivo_inteiro_fica_no_mesmo_shard():
    coleta = _coleta([4, 4, 4])
    for i in (1, 2):
        fatia = selecionar(coleta, f'{i}/2')
        arquivos = {nodeid.split('::')[0] for nodeid in fatia}
        for arquivo in arquivos:
            assert all(nodeid in fatia for nodeid in coleta if nodeid.startswith(arquivo + '::'))


def test_coleta_vazia_em_shard_devolve_vazio():
    assert selecionar([], '2/3') == []


def test_escrever_listas_grava_completa_e_parte(tmp_path):
    escrever_listas(str(tmp_path), '2', ['a::x', 'a::y', 'b::z'], ['b::z'])
    assert (tmp_path / 'completa-2.txt').read_text(encoding='utf-8') == 'a::x\na::y\nb::z\n'
    assert (tmp_path / 'parte-2.txt').read_text(encoding='utf-8') == 'b::z\n'


@pytest.mark.parametrize('nome', ['../fora', 'a b', '', 'x/y'])
def test_escrever_listas_recusa_nome_de_shard_fora_do_padrao(tmp_path, nome):
    with pytest.raises(ValueError):
        escrever_listas(str(tmp_path), nome, ['a::x'], ['a::x'])
    assert list(tmp_path.iterdir()) == []
