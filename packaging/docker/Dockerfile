# LarpCode CLI container image (no desktop app).
#
# Build:
#   docker build -t larpcode packaging/docker
#
# Run the TUI in the current directory:
#   docker run -it --rm -v "$PWD:/workspace" larpcode
#
# Keep sessions, settings, and providers between runs:
#   docker run -it --rm -v "$PWD:/workspace" \
#     -v larpcode-data:/root/.local/share/opencode larpcode
#
# Pass --build-arg LARPCODE_VERSION=1.1.0 to pin a release.

FROM debian:bookworm-slim

ARG LARPCODE_VERSION=

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Host bind mounts are owned by another user; trust them inside the container.
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system --add safe.directory '*'

# The Linux CLI installs to ~/.local/bin. ENV puts it on PATH for every shell,
# so no terminal startup file needs to be edited.
ENV PATH="/root/.local/bin:${PATH}" \
    LANG=C.UTF-8 \
    TERM=xterm-256color

RUN if [ -n "$LARPCODE_VERSION" ]; then \
        curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh \
            | tr -d '\r' | sh -s -- --version "$LARPCODE_VERSION"; \
    else \
        curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh \
            | tr -d '\r' | sh; \
    fi

WORKDIR /workspace

ENTRYPOINT ["larpcode"]
