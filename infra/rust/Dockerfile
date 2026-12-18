# Imagem da pilha Rust (spec 019 R9; spec 020 T5.1). Build multi-estágio com a toolchain fixada em
# `rust-toolchain.toml` (1.100.1) e o `wasm-bindgen-cli` fixado em `ferramentas-rust.toml` (0.2.130).
# Contexto: a raiz do repositório (`infra/rust/compose.yaml` usa `context: ../..`). Produz um único
# binário `banco` (migração/seed) e um binário `web` (axum + Leptos), mais a ponte wasm do mapa.
# Imagens-base fixadas por versão e digest multi-arquitetura do índice (Docker Hub, conferidos em 2026-12-18;
# `docker buildx imagetools inspect`): a tag sozinha é mutável e o mesmo commit poderia compilar com toolchain/OS
# diferentes. Atualizar só com decisão registrada.
FROM rust:1.100-bookworm@sha256:348bbd81d9ca743b08e1093f830fb4c0460cedbf34e99689bb8f68872a33efd8 AS construcao
WORKDIR /workspace
# Alvo wasm e o CLI do wasm-bindgen: versões do ferramentas-rust.toml, sem CDN nem rede no runtime.
RUN rustup target add wasm32-unknown-unknown \
    && cargo install --locked --version 0.2.130 wasm-bindgen-cli
# `crates/web` embute (include_bytes!) os arquivos do MapLibre e o fundo-google em tempo de compilação,
# por caminho relativo até a raiz: o contexto precisa trazer `servidor/projeto/static`.
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
COPY servidor/projeto/static ./servidor/projeto/static
# Binários nativos em release e a ponte wasm; o wasm-bindgen gera o `.js` e o `_bg.wasm` no mesmo diretório.
RUN cargo build --locked --release -p banco -p web \
    && cargo build --locked --release -p ponte_mapa --target wasm32-unknown-unknown \
    && wasm-bindgen target/wasm32-unknown-unknown/release/ponte_mapa.wasm --target web --out-dir target/wasm32-unknown-unknown/release

# Imagem final: só os artefatos e o que o runtime precisa. `ca-certificates` para o rustls do sqlx
# (padrão `prefer` de SSL do Postgres); o banco e o web não dependem do toolchain.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home aplicacao
COPY --from=construcao /workspace/target/release/banco /usr/local/bin/banco
COPY --from=construcao /workspace/target/release/web /usr/local/bin/web
COPY --from=construcao /workspace/target/wasm32-unknown-unknown/release/ponte_mapa.js /srv/ponte/ponte_mapa.js
COPY --from=construcao /workspace/target/wasm32-unknown-unknown/release/ponte_mapa_bg.wasm /srv/ponte/ponte_mapa_bg.wasm
USER aplicacao
# Sonda `/saude` do web (006 R10; spec 020 R9): 200 só com o banco alcançável, na porta de produção (3000).
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD curl -fsS http://127.0.0.1:3000/saude || exit 1
CMD ["web"]
