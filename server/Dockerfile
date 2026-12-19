FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV LANG=en_US.UTF-8
ENV LC_ALL=en_US.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl wget git jq ripgrep openssh-client \
    python3 python3-pip python3-venv build-essential \
    python3-dev libssl-dev zlib1g-dev libsqlite3-dev \
    libffi-dev libbz2-dev liblzma-dev \
    cmake ninja-build pkg-config \
    lsof strace file zip tree rsync git-lfs zstd \
    gh fd-find sqlite3 \
    tmux tzdata tzdata-legacy iproute2 dnsutils procps unzip sudo gosu locales vim-tiny less \
  && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
  && locale-gen en_US.UTF-8 \
  && rm -rf /var/lib/apt/lists/*

# Install Node.js 22 LTS
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
  && apt-get install -y --no-install-recommends nodejs \
  && rm -rf /var/lib/apt/lists/*

# Install gost v3.3.3 for per-container HTTP/SOCKS5 proxy bridging
ARG TARGETARCH
RUN GOST_ARCH="${TARGETARCH:-amd64}" \
  && curl -fsSL "https://github.com/go-gost/gost/releases/download/v3.3.3/gost_3.3.3_linux_${GOST_ARCH}.tar.gz" -o /tmp/gost.tar.gz \
  && tar -xzf /tmp/gost.tar.gz -C /tmp gost \
  && mv /tmp/gost /usr/local/bin/gost \
  && chmod 755 /usr/local/bin/gost \
  && rm -f /tmp/gost.tar.gz

# Install headless Orca Server when provided via server/cache/orca-server-linux-x64.tar.gz
# or --build-arg ORCA_SERVER_URL=<https-url>. When omitted (e.g., public GHCR base image),
# entrypoint.sh automatically unpacks /opt/orca-cache/orca-server-linux-x64.tar.gz on first boot.
ARG ORCA_SERVER_URL=""
ARG REQUIRE_ORCA_SERVER="0"
COPY cache/ /tmp/orca-cache/
RUN mkdir -p /opt/orca-server \
  && if [ -f /tmp/orca-cache/orca-server-linux-x64.tar.gz ]; then \
       tar -xzf /tmp/orca-cache/orca-server-linux-x64.tar.gz --strip-components=1 -C /opt/orca-server \
       && ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide; \
     elif [ -n "${ORCA_SERVER_URL}" ]; then \
       curl -fsSL "${ORCA_SERVER_URL}" -o /tmp/orca-server.tar.gz \
       && tar -xzf /tmp/orca-server.tar.gz --strip-components=1 -C /opt/orca-server \
       && ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide \
       && rm -f /tmp/orca-server.tar.gz; \
     elif [ "${REQUIRE_ORCA_SERVER}" = "1" ]; then \
       echo "[ERROR] REQUIRE_ORCA_SERVER=1 but server/cache/orca-server-linux-x64.tar.gz and ORCA_SERVER_URL are both missing" >&2; \
       exit 1; \
     else \
       echo "[orca-node] Public base image build: mount /opt/orca-fleet/cache:/opt/orca-cache:ro at runtime or pass ORCA_SERVER_URL"; \
     fi \
  && rm -rf /tmp/orca-cache

# Create isolated non-root coder user and dedicated unprivileged _proxy user (UID != 0, != 1001)
# Passwordless sudo is OFF by default so coder cannot read root-only or _proxy secret boundaries
# (/etc/gost/gost.yaml 0600 _proxy:_proxy, /run/secrets/* 0600 root:root). Opt in with ORCA_CODER_SUDO=1.
ARG ORCA_CODER_SUDO=0
RUN groupadd --system _proxy \
  && useradd --system --gid _proxy --home-dir /nonexistent --shell /usr/sbin/nologin _proxy \
  && useradd -m -u 1001 -s /bin/bash coder \
  && if [ "${ORCA_CODER_SUDO}" = "1" ]; then \
       echo "coder ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/coder && chmod 440 /etc/sudoers.d/coder; \
     else rm -f /etc/sudoers.d/coder; fi

# Install official native Claude Code CLI into /opt/claude-code (never shadowed by /home/coder volume)
# Hardened (v2.8 / P2-05): /opt/claude-code and its binary are root:root 0755 (executable, non-writable by coder).
RUN mkdir -p /tmp/claude-install-home /opt/claude-code \
  && chown -R coder:coder /tmp/claude-install-home \
  && su - coder -c "HOME=/tmp/claude-install-home curl -fsSL https://claude.ai/install.sh | HOME=/tmp/claude-install-home bash" \
  && CLAUDE_BIN="$(readlink -f /tmp/claude-install-home/.local/bin/claude)" \
  && cp -a "${CLAUDE_BIN}" /opt/claude-code/claude \
  && chown -R root:root /opt/claude-code \
  && chmod 755 /opt/claude-code /opt/claude-code/claude \
  && ln -sf /opt/claude-code/claude /usr/local/bin/claude \
  && rm -rf /tmp/claude-install-home \
  && su - coder -c "claude --version && node -v && (command -v orca-ide >/dev/null 2>&1 && orca-ide --version || echo 'orca-ide: deferred to runtime cache')"

# Ensure login shells for coder consistently load /etc/profile.d/orca-env.sh without duplicating PATH (v2.8 / P2-06)
RUN printf '%s\n' \
    '# ~/.profile: executed by login shells for coder (managed by orca-claude v2.8)' \
    '[ -f /etc/profile.d/orca-env.sh ] && . /etc/profile.d/orca-env.sh' \
    'if [ -n "${BASH_VERSION:-}" ] && [ -f "$HOME/.bashrc" ]; then' \
    '  . "$HOME/.bashrc"' \
    'fi' \
    > /home/coder/.profile \
  && chown coder:coder /home/coder/.profile \
  && chmod 644 /home/coder/.profile

# Disable Claude Code background auto-updater and non-essential telemetry across all shells,
# align ORCA_USER_DATA_PATH, and enable Node 22 native fetch() HTTP_PROXY/HTTPS_PROXY support globally (v2.5/v2.8).
ENV ORCA_USER_DATA_PATH=/home/coder/.orca-data
ENV DISABLE_AUTOUPDATER=1
ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
ENV NODE_USE_ENV_PROXY=1

# Neutral default workspace and relay mount directories (legacy /home/coder/workspaces remains supported)
RUN mkdir -p /workspace /srv/relay /home/coder/workspaces \
  && chown coder:coder /workspace /srv/relay /home/coder/workspaces

WORKDIR /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY bin/local-doh-dns.py /usr/local/bin/local-doh-dns.py
COPY bin/orca-supervisor.py /usr/local/bin/orca-supervisor.py
# Credential-free egress RTT probe used by fleet-status --check-rtt (installed by entrypoint)
COPY bin/egress-probe.sh /usr/local/share/orca/egress-probe.sh
# Embed zero-dependency UsageHub into /opt/usage-hub for single-container mode
# (default OFF; activated only when ORCA_ENABLE_EMBEDDED_USAGE_HUB=1).
COPY --chown=root:root usage-hub /opt/usage-hub
RUN chmod 755 \
  /usr/local/bin/entrypoint.sh \
  /usr/local/bin/local-doh-dns.py \
  /usr/local/bin/orca-supervisor.py \
  /usr/local/share/orca/egress-probe.sh \
  /opt/usage-hub \
  && find /opt/usage-hub -type d -exec chmod 755 {} + \
  && find /opt/usage-hub -type f -exec chmod 644 {} + \
  && if [ -d /opt/usage-hub/scripts ]; then find /opt/usage-hub/scripts -type f -name '*.sh' -exec chmod 755 {} +; fi

# node4: run containers with `docker run --init` (tini as PID 1) so orphaned claude/bash
# children from closed PTYs are reaped even if orcad restarts.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
