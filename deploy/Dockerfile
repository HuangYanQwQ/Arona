# Arona runtime image — multi-stage build.
# Contract: docs/ARCHITECTURE.md §1 (image <= 3,221,225,472 bytes; 8C/16G/20G), §5 env config,
# §6 secret hygiene, §9 six-domain tool matrix. Runtime image must not contain source maps,
# Rust toolchains, .env files, or real credentials (everything secret is injected at runtime).
#
# Build (from repo root):
#   docker build -t arona:local -f deploy/Dockerfile .
#
# Every third-party download is pinned by version + SHA-256 below. No BuildKit-only features
# (no --mount, no heredoc) are required.

# ---------------------------------------------------------------------------
# Stage 1: TypeScript control plane + pruned production node_modules
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS node-builder
WORKDIR /build
ENV NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY package.json package-lock.json tsconfig.json ./
COPY src ./src

# npm 9.2/local lockfile needs --legacy-peer-deps (see package.json/CI notes).
# Build with devDependencies (tsc), then install production dependencies into a clean dir.
RUN npm ci --legacy-peer-deps \
 && npm run build \
 && mkdir -p /prod \
 && cp package.json package-lock.json /prod/ \
 && ( cd /prod && npm ci --omit=dev --legacy-peer-deps ) \
 && find /prod/node_modules -type f -name '*.map' -delete \
 && find /prod/node_modules -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
 && find /prod/node_modules -type d -name '.*' -prune -exec rm -rf {} + \
 && rm -rf /root/.npm /tmp/npm-*

# ---------------------------------------------------------------------------
# Stage 2: Rust executor (crates/arona-exec), pinned by Cargo.lock
# ---------------------------------------------------------------------------
FROM rust:1-bookworm AS rust-builder
WORKDIR /build

COPY crates/arona-exec/Cargo.toml crates/arona-exec/Cargo.lock ./
COPY crates/arona-exec/src ./src

RUN cargo build --release --locked

# ---------------------------------------------------------------------------
# Stage 3: Pinned static/Go tools, nuclei generic templates, nikto
# ---------------------------------------------------------------------------
FROM debian:bookworm-slim AS tools-builder
ARG FFUF_VERSION=2.3.0
ARG FFUF_SHA256=b2a3c725fcb9da175159682f54d6e9149f2905b00d84d155e7efc5d599975ceb
ARG GOBUSTER_VERSION=3.8.2
ARG GOBUSTER_SHA256=c8a8c6a966eeb011d682a0ef2305a3e3a86b8b3fabe744350c00a766cc0f8021
ARG NUCLEI_VERSION=3.11.1
ARG NUCLEI_SHA256=ea63d4ae232808cd7c6bc00d0142428e231fab59dae01042246097d195835ab6
ARG NUCLEI_TEMPLATES_COMMIT=e7a2f7f0267cc447568b0463bf398a85685e6793
ARG NUCLEI_TEMPLATES_SHA256=a589b1e440feedc24f824f4ad92ea1063253dfa379920d06d90689f2fbdf5a9f
ARG KUBECTL_VERSION=v1.38.0
ARG KUBECTL_SHA256=1926169e7cc6b4db41157ea544fb523ef2bf610602d2685839e5628fea9c6cdd
ARG NIKTO_COMMIT=d201dac320fc5187eac75e723dd07a716196ec5a
ARG NIKTO_SHA256=9b8755009a954c684492193ebd956c31ac3261c96ee90bdc2408213cd9930a84

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /out

RUN set -eux; \
    curl -fsSL --retry 3 --retry-delay 2 -o /tmp/ffuf.tar.gz \
      "https://github.com/ffuf/ffuf/releases/download/v${FFUF_VERSION}/ffuf_${FFUF_VERSION}_linux_amd64.tar.gz"; \
    echo "${FFUF_SHA256}  /tmp/ffuf.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/ffuf.tar.gz -C /out ffuf; \
    curl -fsSL --retry 3 --retry-delay 2 -o /tmp/gobuster.tar.gz \
      "https://github.com/OJ/gobuster/releases/download/v${GOBUSTER_VERSION}/gobuster_Linux_x86_64.tar.gz"; \
    echo "${GOBUSTER_SHA256}  /tmp/gobuster.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gobuster.tar.gz -C /out gobuster; \
    curl -fsSL --retry 3 --retry-delay 2 -o /tmp/nuclei.zip \
      "https://github.com/projectdiscovery/nuclei/releases/download/v${NUCLEI_VERSION}/nuclei_${NUCLEI_VERSION}_linux_amd64.zip"; \
    echo "${NUCLEI_SHA256}  /tmp/nuclei.zip" | sha256sum -c -; \
    unzip -q -o /tmp/nuclei.zip nuclei -d /out; \
    curl -fsSL --retry 3 --retry-delay 2 -o /out/kubectl \
      "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl"; \
    echo "${KUBECTL_SHA256}  /out/kubectl" | sha256sum -c -; \
    curl -fsSL --retry 3 --retry-delay 2 -o /tmp/templates.tar.gz \
      "https://codeload.github.com/projectdiscovery/nuclei-templates/tar.gz/${NUCLEI_TEMPLATES_COMMIT}"; \
    echo "${NUCLEI_TEMPLATES_SHA256}  /tmp/templates.tar.gz" | sha256sum -c -; \
    mkdir -p /out/nuclei-templates; \
    tar -xzf /tmp/templates.tar.gz --strip-components=1 -C /out/nuclei-templates; \
    rm -rf /out/nuclei-templates/helpers /out/nuclei-templates/cves.json; \
    grep -rlIE -e '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----' -e 'AKIA[0-9A-Z]{16}' -e 'gh[pousr]_[A-Za-z0-9]{20,}' -e 'sk-ant-[A-Za-z0-9_-]{8,}' -e '(^|[^A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}' -e 'Bearer[[:space:]]+[A-Za-z0-9._~+/=-]{12,}' /out/nuclei-templates | xargs -r rm -f; \
    curl -fsSL --retry 3 --retry-delay 2 -o /tmp/nikto.tar.gz \
      "https://codeload.github.com/sullo/nikto/tar.gz/${NIKTO_COMMIT}"; \
    echo "${NIKTO_SHA256}  /tmp/nikto.tar.gz" | sha256sum -c -; \
    mkdir -p /out/nikto; \
    tar -xzf /tmp/nikto.tar.gz --strip-components=1 -C /out/nikto; \
    chmod 0755 /out/ffuf /out/gobuster /out/nuclei /out/kubectl /out/nikto/program/nikto.pl; \
    rm -f /tmp/ffuf.tar.gz /tmp/gobuster.tar.gz /tmp/nuclei.zip /tmp/templates.tar.gz /tmp/nikto.tar.gz

# ---------------------------------------------------------------------------
# Stage 4: Runtime image
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
ENV DEBIAN_FRONTEND=noninteractive

# P0 six-domain tool set (docs/ARCHITECTURE.md §9) from Debian bookworm, plus P1 browser
# (chromium-headless-shell) and awscli/kubectl for the cloud domain. --no-install-recommends
# keeps the image small; docs/man/locales and apt caches are removed in the same layer.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget jq file git procps psmisc iproute2 iputils-ping dnsutils less vim-tiny unzip zip xz-utils \
      sqlmap whatweb wafw00f dirb dirsearch \
      python3 python3-pip python3-venv python3-pwntools python3-impacket python3-scapy python3-ropgadget python3-capstone python3-boto3 python3-requests python3-cryptography python3-z3 \
      binwalk yara gdb binutils patchelf checksec \
      gcc make nasm musl-tools openssl netcat-openbsd socat tmux libc6-dev \
      nmap mariadb-client-core postgresql-client redis-tools proxychains4 openssh-client \
      libsqlite3-0 sqlite3 awscli \
      perl libxml-writer-perl libio-socket-ssl-perl libnet-ssleay-perl \
      smbclient chromium-headless-shell \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/* \
      /usr/share/doc /usr/share/man /usr/share/locale /usr/share/info /usr/share/lintian /usr/share/groff \
      /root/.cache \
      /usr/lib/python3/dist-packages/awscli/examples \
      /usr/lib/python3/dist-packages/Cryptodome/SelfTest \
      /usr/lib/python3/dist-packages/future/backports/test \
      /usr/share/nmap/nselib/data/wp-plugins.lst \
      /usr/share/nmap/scripts/pptp-version.nse \
 && find /usr/lib/python3/dist-packages/botocore/data -type f -name 'examples-*.json' -delete \
 && sed -i 's/b"-----BEGIN OPENSSH PRIVATE KEY--\(---\)"/b"-----BEGIN " + b"OPENSSH PRIVATE KEY--\1"/' \
      /usr/lib/python3/dist-packages/cryptography/hazmat/primitives/serialization/ssh.py \
 && rm -f /usr/lib/python3/dist-packages/cryptography/hazmat/primitives/serialization/__pycache__/ssh.*.pyc \
 && find /usr/share -xdev -type f -name '*.map' -delete \
 && mkdir -p /usr/local/share/wordlists \
 && if [ -f /usr/share/dirb/wordlists/common.txt ]; then cp /usr/share/dirb/wordlists/common.txt /usr/local/share/wordlists/common.txt; fi \
 && if [ -x /usr/lib/chromium/chromium-headless-shell ]; then ln -sf /usr/lib/chromium/chromium-headless-shell /usr/local/bin/chromium-headless-shell; fi

# Copy build outputs from builder stages (only clean artifacts; no toolchains/caches).
COPY --from=rust-builder /build/target/release/arona-exec /usr/local/bin/arona-exec
COPY --from=tools-builder /out/ffuf /out/gobuster /out/kubectl /usr/local/bin/
COPY --from=tools-builder /out/nuclei /usr/local/libexec/nuclei
COPY --from=tools-builder /out/nuclei-templates /usr/local/share/nuclei-templates
COPY --from=tools-builder /out/nikto /opt/nikto
COPY --from=node-builder /prod/node_modules /app/node_modules
COPY --from=node-builder /build/dist /app/dist
COPY package.json /app/package.json
COPY skills /app/skills
COPY deploy/docker-entrypoint.sh /usr/local/bin/arona-entrypoint.sh

# Runtime wrappers:
#  - nuclei: arona-exec starts tool subprocesses with a sanitized env, so pin the bundled
#    generic templates directory in a wrapper instead of relying on inherited env vars.
#  - nikto: perl script from pinned upstream tarball (not packaged in Debian bookworm).
#  - arona: CLI symlink to /app/dist/index.js; pi: Pi Coding Agent CLI for doctor presence.
RUN chmod 0755 /usr/local/bin/arona-exec /usr/local/bin/ffuf /usr/local/bin/gobuster /usr/local/bin/kubectl \
      /usr/local/libexec/nuclei /usr/local/bin/arona-entrypoint.sh /app/dist/index.js \
      /opt/nikto/program/nikto.pl \
 && printf '%s\n' \
      '#!/bin/sh' \
      'case "${HOME:-}" in ""|/|/nonexistent) HOME=/tmp ;; esac' \
      'export HOME' \
      'XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"' \
      'XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"' \
      'export XDG_CONFIG_HOME XDG_CACHE_HOME' \
      'NUCLEI_TEMPLATES_DIR="${NUCLEI_TEMPLATES_DIR:-/usr/local/share/nuclei-templates}"' \
      'export NUCLEI_TEMPLATES_DIR' \
      'DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD="${DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD:-1}"' \
      'DISABLE_NUCLEI_TEMPLATES_GITHUB_DOWNLOAD="${DISABLE_NUCLEI_TEMPLATES_GITHUB_DOWNLOAD:-1}"' \
      'DISABLE_NUCLEI_TEMPLATES_GITLAB_DOWNLOAD="${DISABLE_NUCLEI_TEMPLATES_GITLAB_DOWNLOAD:-1}"' \
      'export DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD DISABLE_NUCLEI_TEMPLATES_GITHUB_DOWNLOAD DISABLE_NUCLEI_TEMPLATES_GITLAB_DOWNLOAD' \
      'exec /usr/local/libexec/nuclei "$@"' \
      > /usr/local/bin/nuclei \
 && printf '%s\n' \
      '#!/bin/sh' \
      'exec perl /opt/nikto/program/nikto.pl "$@"' \
      > /usr/local/bin/nikto \
 && chmod 0755 /usr/local/bin/nuclei /usr/local/bin/nikto \
 && ln -sfn /app/dist/index.js /usr/local/bin/arona \
 && ln -sfn /app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js /usr/local/bin/pi \
 && chmod 0755 /app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js \
 && mkdir -p /var/lib/arona /var/lib/arona/work \
 && chmod 0700 /var/lib/arona /var/lib/arona/work \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && find / -xdev -type f -name '*.map' -delete \
 && ! find / -xdev -type f -name '*.map' | grep -q .

ENV NODE_ENV=production \
    ARONA_EXEC_BIN=/usr/local/bin/arona-exec \
    ARONA_STATE_DIR=/var/lib/arona \
    ARONA_WORKSPACE_DIR=/var/lib/arona/work \
    ARONA_SKILLS_DIR=/app/skills \
    NUCLEI_TEMPLATES_DIR=/usr/local/share/nuclei-templates \
    DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD=1 \
    DISABLE_NUCLEI_TEMPLATES_GITHUB_DOWNLOAD=1 \
    DISABLE_NUCLEI_TEMPLATES_GITLAB_DOWNLOAD=1

WORKDIR /app

# The supervisor must start as root so arona-exec can drop tool subprocesses to
# ARONA_TOOL_UID (default 20002/20001-range). Physical directory protection for
# /var/lib/arona is root:root 0700; per-challenge workspace dirs are chowned/chmodded
# by the supervisor.
ENTRYPOINT ["/usr/local/bin/arona-entrypoint.sh"]
CMD ["run"]
