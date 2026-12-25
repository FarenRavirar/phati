# Imagem da pilha Rust (spec 019 R9; spec 020 T5.1). Build multi-estágio com a toolchain fixada em
# `rust-toolchain.toml` (1.100.1). Contexto: a raiz do repositório (`infra/rust/compose.yaml` usa `context: ../..`).
# Produz um binário `banco` (migração/seed) e um binário `web` (axum), que serve o build do SvelteKit (T5.9.1: sem
# SSR Leptos nem ponte do mapa).
# Imagens-base fixadas por versão e digest multi-arquitetura do índice (Docker Hub, conferidos em 2026-12-18;
# `docker buildx imagetools inspect`): a tag sozinha é mutável e o mesmo commit poderia compilar com toolchain/OS
# diferentes. Atualizar só com decisão registrada.
FROM rust:1.100-trixie@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f AS construcao
# GDAL de sistema (crate gdal 0.19.0 exige GDAL 3.8 a 3.13; trixie traz 3.10.3, bookworm 3.6.2). Decisão em plan.md (T5.5.1).
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgdal-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
# Binários nativos em release.
RUN cargo build --locked --release -p banco -p web

# Front SvelteKit (spec 020 T5.9.8, D-fase 5.9): estágio Node só para `npm ci` e `npm run build` de `web/`. Imagem Node 24
# (a mesma do setup-node do CI, ci.yml) fixada por digest do índice multi-arquitetura (Docker Hub, `docker buildx
# imagetools inspect node:24-trixie-slim`, medido em 2026-12-22). Só copia o que o build usa: `node_modules`, `build/` e
# `.svelte-kit/` do host ficam fora do contexto. A saída `build/` vai para a imagem final; o Node não.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS web
WORKDIR /web
COPY web/package.json web/package-lock.json web/tsconfig.json web/vite.config.ts web/csp.config.ts ./
COPY web/src ./src
# Arquivos da 012 importados por `web/src` (`../../../../servidor/...` resolve para `/servidor` neste estágio): tokens, estilos, logos, kit e ajustes.
COPY servidor/projeto/static/projeto/agrion/tokens /servidor/projeto/static/projeto/agrion/tokens
# Visual da 012 (spec 012, R1 e R2; layout raiz, molde público e casca): estilos, kit, logos e ajustes próprios (o diretório
# `projeto` inteiro, 2,8 MB, leva `agrion-proprio.css` e as logos; só o estágio de build usa).
COPY servidor/projeto/static/projeto/agrion/styles /servidor/projeto/static/projeto/agrion/styles
COPY servidor/projeto/static/projeto/agrion/ui_kits/web /servidor/projeto/static/projeto/agrion/ui_kits/web
COPY servidor/projeto/static/projeto /servidor/projeto/static/projeto
RUN npm ci --ignore-scripts \
    && npm run build

# Imagem final: só os artefatos e o que o runtime precisa. `ca-certificates` para o rustls do sqlx
# (padrão `prefer` de SSL do Postgres); o banco e o web não dependem do toolchain. Sem Node e sem npm: o front
# já vem compilado do estágio `web`.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl libgdal36 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home aplicacao
COPY --from=construcao /workspace/target/release/banco /usr/local/bin/banco
COPY --from=construcao /workspace/target/release/web /usr/local/bin/web
# Build estático do SvelteKit: o axum serve por `PHATI_WEB_ESTATICO` (crates/web/src/estatico.rs).
COPY --from=web /web/build /srv/web
ENV PHATI_WEB_ESTATICO=/srv/web
USER aplicacao
# Sonda `/saude` do web (006 R10; spec 020 R9): 200 só com o banco alcançável, na porta de produção (3000).
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD curl -fsS http://127.0.0.1:3000/saude || exit 1
CMD ["web"]
