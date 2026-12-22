# infra/vm — limpeza do Docker e alerta de disco da VM

Arquivos versionados, a instalar na VM pelo mantenedor (o agente não escreve em `/etc`, `/usr/local/sbin` nem chama `systemctl`).

| Arquivo | Vai para (na VM) | O que faz |
|---|---|---|
| `daemon.json` | `/etc/docker/daemon.json` | Rotação dos logs dos contêineres (`json-file`, 10m x 3) e GC do BuildKit com teto de 20GB. |
| `phati-limpeza-docker.sh` | `/usr/local/sbin/phati-limpeza-docker` | contêiner parado do phati (`ps` com filtro e `rm` seletivo por nome `^phati` e idade, sem `container prune`), `image` (dangling) e `builder prune` com `until=168h`; imagens tagueadas de teste (`phati-t*-teste-*`, `phati017-*`, `phati020-*`) com mais de 168 h e sem contêiner, por `rmi` sem `-f`; depois `system df`. Sem volume. |
| `phati-limpeza-docker.service` + `.timer` | `/etc/systemd/system/` | Roda a limpeza todo dia às 04:30 (+ até 10 min), sob `flock -w 3600 -E 75 /opt/phati/.trava`. |
| `phati-alerta-disco.sh` | `/usr/local/sbin/phati-alerta-disco` | Sai 1 com `ALERTA` quando `/` chega a 80%. |
| `phati-alerta-disco.service` + `.timer` | `/etc/systemd/system/` | Checa a cada hora. |
| `phati-limpeza-target.sh` | `~/phati-dev/infra/vm/` (roda do próprio repositório) | Apaga, no `target/` do Cargo, unidades de build e sessões `incremental` sem uso há mais de 4 dias. Usuário, sem sudo. |
| `phati-limpeza-target.service` + `.timer` | `~/.config/systemd/user/` | Roda a limpeza do `target/` todo dia às 05:15 (+ até 10 min), `Persistent=true`. |

Teste: `scripts/limpeza-vm.test.js` (roda no `testes:node` do CI).

## Limpeza do `target/` do Cargo (usuário, sem sudo)

O `target/` do workspace Rust passa de 100 GB na VM de desenvolvimento. Esta limpeza é do usuário `ubuntu`, não da VM de homologação, e mexe só em `target/`.

- Alvo: `<target>/<perfil>/build/<pacote>/<16 hex>` com `fingerprint/` dentro (e `<triple>/` na frente, se houver), e `<target>/<perfil>/incremental/<crate>/s-*`.
- "Último uso" da unidade: o maior entre atime e mtime dos arquivos dela. Pasta entra só pelo mtime, porque ler pasta renova o atime e a própria varredura não pode contar como uso. Medido em 2026-12-22: `cargo check -p banco` sem recompilar renovou o atime de 652 arquivos (618 em `fingerprint/`), sem alterar mtime; com `relatime` o atime só avança quando é anterior ao mtime ou tem mais de 24 h.
- Prazo: 4 dias (`PRAZO_DIAS` em `phati-limpeza-target.sh`).
- Recusa: argumento vazio, diretório inexistente, `target` que é symlink, sem `CACHEDIR.TAG`. Não segue symlink. Sai sem fazer nada se `cargo` ou `rustc` estiver rodando.
- Erro ao ler ou apagar uma unidade (por exemplo, arquivo de outro dono) é relatado em stderr e a saída é 1.
- `--dry-run` lista o que sairia e estima os bytes, sem apagar.

Comandos (usuário, sem sudo):

```bash
~/phati-dev/infra/vm/phati-limpeza-target.sh --dry-run ~/phati-dev/target
mkdir -p ~/.config/systemd/user
install -m 0644 ~/phati-dev/infra/vm/phati-limpeza-target.service ~/phati-dev/infra/vm/phati-limpeza-target.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now phati-limpeza-target.timer
loginctl enable-linger ubuntu   # para o timer rodar sem sessão aberta
```

Verificação: `systemctl --user list-timers | rg phati-limpeza-target`, `systemctl --user start phati-limpeza-target.service; echo $?`, `journalctl --user -u phati-limpeza-target.service -n 20`.

## Comandos de instalação (ação do mantenedor)

```bash
sudo install -m 0644 infra/vm/daemon.json /etc/docker/daemon.json
sudo install -m 0755 infra/vm/phati-limpeza-docker.sh /usr/local/sbin/phati-limpeza-docker
sudo install -m 0755 infra/vm/phati-alerta-disco.sh /usr/local/sbin/phati-alerta-disco
sudo install -m 0644 infra/vm/phati-limpeza-docker.service infra/vm/phati-limpeza-docker.timer infra/vm/phati-alerta-disco.service infra/vm/phati-alerta-disco.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now phati-limpeza-docker.timer phati-alerta-disco.timer
```

Antes de instalar o `daemon.json`: ele exige reinício do `docker.service`, o que derruba os contêineres por alguns segundos. Fazer em janela sem implantação. Os logs só ganham rotação nos contêineres **criados depois** (doc do Docker: "Existing containers don't use the new logging configuration automatically"); os atuais seguem sem teto até serem recriados pela próxima implantação.

Verificação depois da instalação: `docker info --format '{{.LoggingDriver}}'`, `systemctl list-timers | rg phati`, `systemctl start phati-alerta-disco.service; echo $?`.

Scripts de implantação na VM: `implantar.sh`, `backup.sh` e `restaurar.sh` não rodam do checkout do SHA. Segundo o comentário de `scripts/implantar.sh` (linha 538), eles ficam em `/opt/phati/bin`, de dono root, e o `backup.sh` ao lado do `implantar.sh` é chamado por esse caminho. Mudança em `scripts/implantar.sh`, `backup.sh` ou `restaurar.sh` só vale depois de reinstalar (ação do mantenedor, não feita pelo agente):

```bash
sudo install -m 0755 scripts/implantar.sh scripts/backup.sh scripts/restaurar.sh /opt/phati/bin/
```

Não medido: o caminho exato do comando forçado em `authorized_keys` da VM (o agente não lê a chave nem o `authorized_keys`). Confirmar antes de dar a reinstalação por feita. Já a limpeza do Docker chamada pelo deploy (`limpar_docker`) lê `infra/vm/phati-limpeza-docker.sh` do próprio checkout do SHA, então não precisa dessa reinstalação.

## Fora do escopo deste pacote

- Ninguém roda `docker volume prune`. Não entra em script, workflow nem unidade; a varredura do teste falha se aparecer.
- O canal de aviso do alerta (e-mail, mensagem, painel) não está montado: hoje o alerta fica visível em `systemctl --failed` e no journal.
- Imagens com tag de produto (azul, verde, bancos) não são tocadas: `image prune` só pega dangling, e a remoção das de teste usa `rmi` sem `-f`, que recusa imagem em uso por contêiner (inclusive parado, como a do rollback).
- Medido em 2026-12-22 (`docker images`, leitura): 1011 imagens, 0 dangling, 952 com `teste` no nome. Por isso o `image prune` sozinho não liberava nada; o acúmulo é de tag de teste.
- Limpeza ao fim do deploy: `scripts/implantar.sh` chama `infra/vm/phati-limpeza-docker.sh` do próprio checkout do SHA, só nos dois caminhos de sucesso (rollback rápido e implantação normal). Sem sudo e sem `flock` aninhado: o deploy já roda sob a trava `/opt/phati/.trava`. Falha da limpeza não muda o rc do deploy e sai como `AVISO: LIMPEZA DOCKER FALHOU (rc=N)` no stderr. SHA sem o script avisa que nada foi limpo. Teste: `scripts/implantacao.test.js` (grupo "limpeza Docker").
- Medido em 2026-12-22 (contêiner parado descartável, tag `phati-medicao-rmi:1`, removido depois): `docker rmi` sem `-f` com contêiner parado usando a imagem sai com rc 1 ("must be forced"); sem contêiner, rc 0. Por isso a limpeza das de teste nunca força.
