#!/bin/bash
# Local-only native server. Server data lives under .local. local-account shares the user Claude profile.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export PATH="$PWD/.tools/node/bin:$PATH"
[[ $(uname -s) == Darwin && $(node -p 'process.versions.node.split(".")[0]') == 24 ]]
state="$PWD/.local/mac-native"
mkdir -p "$state"/{home,config,data}
case "${1:-start}" in
  build)
    node node_modules/vite/bin/vite.js build --config apps/desktop/vite.config.ts --outDir "$PWD/.local/web" --emptyOutDir
    exit ;;
  start) profile=(HOME="$state/home" CLAUDE_CONFIG_DIR="$state/config") ;;
  local-account) profile=(HOME="$HOME") ;;
  *) echo "Usage: $0 [build|start|local-account]" >&2; exit 2 ;;
esac
[[ -f .local/web/index.html ]] || { echo "Run $0 build first" >&2; exit 1; }
cli=$(command -v claude)
if [[ ! -s "$state/token" ]]; then openssl rand -hex 32 > "$state/token"; fi
if [[ ! -s "$state/cert.pem" || ! -s "$state/key.pem" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 -keyout "$state/key.pem" -out "$state/cert.pem" -config <(printf '%s\n' '[req]' 'distinguished_name=dn' 'prompt=no' 'x509_extensions=ext' '[dn]' 'CN=localhost' '[ext]' 'subjectAltName=IP:127.0.0.1,DNS:localhost')
fi
openssl x509 -in "$state/cert.pem" -noout -fingerprint -sha256
exec env -i PATH="$PATH" "${profile[@]}" USER="$(id -un)" SHELL=/bin/zsh TMPDIR="$TMPDIR" LANG=en_US.UTF-8 \
  CLAUDE_PATH="$cli" PROXY_ADAPTER=claude-code \
  PROXY_HOST=127.0.0.1 PROXY_PORT=8787 PROXY_RELEASE_REPO=none PROXY_TOKEN="$(cat "$state/token")" \
  PROXY_TLS_CERT="$state/cert.pem" PROXY_TLS_KEY="$state/key.pem" \
  PROXY_DATA_DIR="$state/data" PROXY_WEB_DIR="$PWD/.local/web" \
  node --disable-sigusr1 apps/server/src/main.ts
