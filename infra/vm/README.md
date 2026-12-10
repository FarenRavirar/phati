# infra/vm — limpeza do Docker e alerta de disco da VM

Arquivos versionados, a instalar na VM pelo mantenedor (o agente não escreve em `/etc`, `/usr/local/sbin` nem chama `systemctl`).

| Arquivo | Vai para (na VM) | O que faz |
|---|---|---|
| `daemon.json` | `/etc/docker/daemon.json` | Rotação dos logs dos contêineres (`json-file`, 10m x 3) e GC do BuildKit com teto de 20GB. |
| `phati-limpeza-docker.sh` | `/usr/local/sbin/phati-limpeza-docker` | `container`, `image` e `builder prune` com `until=168h`, depois `system df`. Sem volume. |
| `phati-limpeza-docker.service` + `.timer` | `/etc/systemd/system/` | Roda a limpeza todo dia às 04:30 (+ até 10 min), sob `flock -w 3600 -E 75 /opt/phati/.trava`. |
| `phati-alerta-disco.sh` | `/usr/local/sbin/phati-alerta-disco` | Sai 1 com `ALERTA` quando `/` chega a 80%. |
| `phati-alerta-disco.service` + `.timer` | `/etc/systemd/system/` | Checa a cada hora. |

Teste: `scripts/limpeza-vm.test.js` (roda no `testes:node` do CI).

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

## Fora do escopo deste pacote

- Ninguém roda `docker volume prune`. Não entra em script, workflow nem unidade; a varredura do teste falha se aparecer.
- O canal de aviso do alerta (e-mail, mensagem, painel) não está montado: hoje o alerta fica visível em `systemctl --failed` e no journal.
- Imagens com tag (azul, verde, bancos) não são tocadas pela limpeza; só dangling e cache antigo.
