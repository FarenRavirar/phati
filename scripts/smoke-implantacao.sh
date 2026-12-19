#!/usr/bin/env bash
# Smoke externo, sem credencial, depois da implantação (spec 006 R13).
# Uso: smoke-implantacao.sh <url-base>   (ex.: https://host)
# Confere: sonda de saúde, tela de entrada com CSP, painel e API sem sessão negando e, em https, o HSTS.
set -euo pipefail

base="${1:-}"
# Pilha: Django por padrão; `PHATI_PILHA=rust` troca as sondas para a homologação Rust (spec 020 T5.4a): o `/saude` do
# Rust devolve `ok` (não o JSON `{"estado": "ok"}` da Django), e a rota protegida real é `/fazendas` (não `/painel/` nem
# `/api/v1/pessoas`, que não existem na pilha Rust).
pilha="${PHATI_PILHA:-django}"
[[ "$pilha" == django || "$pilha" == rust ]] || { echo "ERRO: PHATI_PILHA inválida: só django (padrão) ou rust" >&2; exit 1; }
# Corpo de /saude que marca "de pé". A Rust devolve exatamente `ok` (texto puro); a Django, o JSON `{"estado": "ok"}`.
# O `==` exato na Rust evita que o JSON da Django (que contém "ok") seja aceito como saúde da Rust.
saude_ok() {
  if [[ "$pilha" == rust ]]; then
    [[ "$1" == ok ]]
  else
    [[ "$1" == *'"estado": "ok"'* ]]
  fi
}
# HTTP puro só para o próprio computador (o teste sobe um servidor local); a implantação real é sempre https.
[[ "$base" =~ ^(https://[^/]+|http://(127\.0\.0\.1|localhost)(:[0-9]+)?)$ ]] || { echo "ERRO: informe a URL base sem caminho: https://… (http:// só em 127.0.0.1 ou localhost)" >&2; exit 1; }

# Espera limitada por /saude: logo depois do `up` o túnel e o app ainda não respondem. Teto total em SMOKE_PRAZO segundos
# (padrão 60); entre as consultas dorme SMOKE_INTERVALO (padrão 2). Cada consulta tem --max-time de no máximo 10 s e nunca
# passa do que resta do prazo. Valores inválidos recusam antes de qualquer consulta. Os dois são de 1 a 3600 s: o teto corta
# número gigante antes da aritmética, e o mínimo de 1 s para o intervalo evita laço de consultas sem pausa. `10#` lê base 10
# (sem ele, `08` seria octal e falharia). O teto de 3600 s (1 h) é escolha folgada sobre o padrão de 60 s, não medida: o tempo de
# subida da VM não foi medido.
prazo="${SMOKE_PRAZO:-60}"
intervalo="${SMOKE_INTERVALO:-2}"
[[ "$prazo" =~ ^[0-9]{1,4}$ ]] && prazo=$((10#$prazo)) && (( prazo >= 1 && prazo <= 3600 )) \
  || { echo "ERRO: SMOKE_PRAZO precisa ser inteiro em segundos, de 1 a 3600" >&2; exit 1; }
[[ "$intervalo" =~ ^[0-9]{1,4}$ ]] && intervalo=$((10#$intervalo)) && (( intervalo >= 1 && intervalo <= 3600 )) \
  || { echo "ERRO: SMOKE_INTERVALO precisa ser inteiro em segundos, de 1 a 3600" >&2; exit 1; }

# Base local (http) numa implantação: o Host é o primeiro de PHATI_HOSTS_PERMITIDOS, o mesmo de implantar.sh e do healthcheck;
# sem ele, o Django recusa o Host do loopback com 400 (spec 011 R8). Nome fora de host é recusado antes de qualquer curl.
host_args=()
if [[ "$base" == http://* && -n "${PHATI_HOSTS_PERMITIDOS:-}" ]]; then
  host_permitido="${PHATI_HOSTS_PERMITIDOS%%,*}"
  [[ "$host_permitido" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "ERRO: primeiro host de PHATI_HOSTS_PERMITIDOS inválido" >&2; exit 1; }
  host_args=(-H "Host: $host_permitido")
fi

falhas=0
confere() { # descrição, código de saída da condição (0 = ok)
  local descricao="$1" codigo="$2"
  if [[ "$codigo" == 0 ]]; then
    echo "ok    $descricao"
  else
    echo "FALHA $descricao" >&2
    falhas=$((falhas + 1))
  fi
}
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "${host_args[@]}" "$@"; }
cabecalhos() { curl -s -D - -o /dev/null --max-time 10 "${host_args[@]}" "$@"; }

# O prazo é contado em milissegundos de relógio monotônico. `$SECONDS` do bash é a diferença entre dois segundos inteiros
# (`floor` de cada ponta), então `SECONDS + prazo` cai num limite inteiro do relógio de parede e o prazo real varia de
# `prazo - 1` a `prazo` s; medido, o prazo de 3 s durou 2036 ms. `/proc/uptime` (centésimos) não corta a fração e não anda
# para trás (`date +%s%3N` anda). Sem `/proc/uptime`, cai em `$SECONDS` (grosso, mas avança: o laço termina). A primeira
# consulta sempre roda: o `--max-time` mínimo é 1 ms (0 no curl seria sem limite).
agora_ms() {
  # Costura de teste: com SMOKE_RELOGIO_MS apontando para um arquivo, o relógio é o valor dele. O teste de agenda o
  # avança por um `sleep` falso no PATH, provando a sequência de consultas sem margem de relógio real.
  if [[ -n "${SMOKE_RELOGIO_MS:-}" ]]; then
    cat "$SMOKE_RELOGIO_MS"
    return
  fi
  local s inteiro frac
  if read -r s _ < /proc/uptime; then
    inteiro="${s%.*}"
    frac="${s#*.}00"
    printf '%s\n' "$(( inteiro * 1000 + 10#${frac:0:2} * 10 ))"
  else
    printf '%s\n' "$(( SECONDS * 1000 ))"
  fi
}
# Milissegundos em segundos com três casas: `--max-time` e `sleep` aceitam fração.
segundos() { printf '%d.%03d' "$(( $1 / 1000 ))" "$(( $1 % 1000 ))"; }

fim_espera=$(( $(agora_ms) + prazo * 1000 ))
corpo=""
while :; do
  restante=$(( fim_espera - $(agora_ms) ))
  if (( restante <= 0 )); then break; fi
  maximo_consulta=$(segundos "$(( restante < 10000 ? restante : 10000 ))")
  corpo="$(curl -s --max-time "$maximo_consulta" "${host_args[@]}" "$base/saude" || true)"
  if saude_ok "$corpo"; then break; fi
  restante=$(( fim_espera - $(agora_ms) ))
  if (( restante <= 0 )); then break; fi
  pausa=$(segundos "$(( restante < intervalo * 1000 ? restante : intervalo * 1000 ))")
  sleep "$pausa"
done
saude_ok "$corpo" && ok=0 || ok=1
confere "/saude devolve estado ok" "$ok"
# Prazo esgotado em /saude: as demais sondas não rodam (o app não está de pé; cada uma seria um erro a mais no log).
if [[ "$ok" != 0 ]]; then
  echo "espera esgotada: /saude não ficou pronto em $prazo s (intervalo de ${intervalo} s): demais verificações não rodaram" >&2
  echo "smoke falhou: 1 verificação(ões)" >&2
  exit 1
fi
[[ "$(status "$base/entrar")" == 200 ]] && ok=0 || ok=1
confere "/entrar responde 200" "$ok"
# Cabeçalhos capturados antes de procurar: `grep -q` num pipe fecharia o curl no meio e, com `pipefail`, reprovaria um
# smoke válido; e a falha do curl depois de emitir cabeçalhos não pode valer como "achei" (CodeRabbit, PR #46).
cab_ok=1
cab="$(cabecalhos "$base/entrar")" && cab_ok=0
[[ "$cab_ok" == 0 ]] && grep -qi '^content-security-policy:' <<<"$cab" && ok=0 || ok=1
confere "/entrar leva Content-Security-Policy" "$ok"
if [[ "$pilha" == rust ]]; then
  # A rota protegida real da Rust é `/fazendas` (302 ao login sem sessão). `/painel/` e `/api/v1/pessoas` são da Django.
  [[ "$(status "$base/fazendas")" =~ ^(301|302|403)$ ]] && ok=0 || ok=1
  confere "/fazendas sem sessão não abre" "$ok"
else
  [[ "$(status "$base/painel/")" =~ ^(301|302|403)$ ]] && ok=0 || ok=1
  confere "/painel/ sem sessão não abre" "$ok"
  [[ "$(status "$base/api/v1/pessoas")" =~ ^(401|403)$ ]] && ok=0 || ok=1  # 404 seria rota ausente, não negação
  confere "API sem sessão nega" "$ok"
fi
if [[ "$base" == https://* ]]; then
  [[ "$cab_ok" == 0 ]] && grep -qi '^strict-transport-security:' <<<"$cab" && ok=0 || ok=1
  confere "HSTS presente" "$ok"
fi

[[ "$falhas" == 0 ]] || { echo "smoke falhou: $falhas verificação(ões)" >&2; exit 1; }
echo "smoke_ok"
