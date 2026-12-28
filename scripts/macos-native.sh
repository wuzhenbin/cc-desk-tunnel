#!/bin/bash
# Local-only native server. Server data lives in ~/.cc-desk-tunnel/mac-native, outside any Git repository, so the
# sessions' working directories under data/native do not pick up this repository's instructions, Git state or memory.
# local-account shares the user Claude profile.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export PATH="$PWD/.tools/node/bin:$PATH"
[[ $(uname -s) == Darwin ]]
state="$HOME/.cc-desk-tunnel/mac-native"
pid_file="$state/service.pid"
log_file="$state/service.log"
lock_file="$state/service.lock"
url=https://127.0.0.1:8787

is_service() {
  [[ "$1" =~ ^[1-9][0-9]*$ ]] &&
    [[ $(ps -ww -p "$1" -o command=) == 'node --disable-sigusr1 apps/server/src/main.ts' ]] &&
    lsof -a -p "$1" -d cwd -Fn 2>/dev/null | grep -Fx "n$PWD" >/dev/null
}

stop_service() {
  local attempt
  if is_service "$1"; then
    kill -TERM "$1" 2>/dev/null || ! is_service "$1" || return 1
    for ((attempt = 0; attempt < 48; attempt++)); do
      is_service "$1" || break
      sleep 0.25
    done
    if is_service "$1"; then
      echo "Service PID $1 is still stopping. See $log_file" >&2
      return 1
    fi
  fi
  rm -f "$pid_file"
}

claude_oauth_token=
case "${1:-start}" in
  build)
    [[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]]
    node node_modules/vite/bin/vite.js build --config apps/desktop/vite.config.ts --outDir "$PWD/.local/web" --emptyOutDir
    exit ;;
  start) profile=(HOME="$state/home" CLAUDE_CONFIG_DIR="$state/config") ;;
  local-account)
    profile=(HOME="$HOME")
    claude_oauth_token=${CLAUDE_CODE_OAUTH_TOKEN:-}
    ;;
  stop) ;;
  *) echo "Usage: $0 [build|start|local-account|stop]" >&2; exit 2 ;;
esac

mkdir -p "$state"
if ! /usr/bin/shlock -p "$$" -f "$lock_file"; then
  echo "Another start or stop is in progress." >&2
  exit 1
fi
trap 'rm -f "$lock_file"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pid=
if [[ -f "$pid_file" ]]; then pid=$(cat "$pid_file"); fi

if [[ "${1:-start}" == stop ]]; then
  stop_service "$pid"
  echo "Background service stopped."
  exit
fi

if is_service "$pid"; then
  echo "Service is already running at $url (PID $pid)."
  exit
fi
rm -f "$pid_file"
if lsof -nP -iTCP:8787 -sTCP:LISTEN >/dev/null; then
  echo "Port 8787 is already in use." >&2
  exit 1
fi

[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]]
[[ -f .local/web/index.html ]] || { echo "Run $0 build first" >&2; exit 1; }
cli=$(command -v claude || echo claude)
codex=${PROXY_CODEX_PATH:-}
if [[ -z "$codex" ]]; then
  if [[ -x "$state/codex-runtime/bin/codex" ]]; then
    codex="$state/codex-runtime/bin/codex"
  else
    codex=$(command -v codex || echo codex)
  fi
fi
profile+=(PROXY_CODEX_PATH="$codex")
mkdir -p "$state"/{home,config,data}
if [[ ! -s "$state/token" ]]; then openssl rand -hex 32 > "$state/token"; fi
if [[ ! -s "$state/cert.pem" || ! -s "$state/key.pem" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 -keyout "$state/key.pem" -out "$state/cert.pem" -config <(printf '%s\n' '[req]' 'distinguished_name=dn' 'prompt=no' 'x509_extensions=ext' '[dn]' 'CN=localhost' '[ext]' 'subjectAltName=IP:127.0.0.1,DNS:localhost')
fi
pid=$(env -i PATH="$PATH" "${profile[@]}" USER="$(id -un)" SHELL=/bin/zsh TMPDIR="${TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR)}" LANG=en_US.UTF-8 \
  CLAUDE_PATH="$cli" PROXY_ADAPTER=claude-code \
  PROXY_HOST=127.0.0.1 PROXY_PORT=8787 PROXY_RELEASE_REPO=none PROXY_TOKEN="$(cat "$state/token")" \
  PROXY_TLS_CERT="$state/cert.pem" PROXY_TLS_KEY="$state/key.pem" \
  PROXY_DATA_DIR="$state/data" PROXY_WEB_DIR="$PWD/.local/web" \
  node --input-type=module - "$log_file" 3< <(printf '%s' "$claude_oauth_token") <<'JS'
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';

// Pass the token through a private pipe so it never becomes a command-line argument.
const oauthToken = readFileSync(3, 'utf8');
closeSync(3);
if (oauthToken) process.env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
const log = openSync(process.argv[2], 'a');
const service = spawn(process.execPath, ['--disable-sigusr1', 'apps/server/src/main.ts'], {
  argv0: 'node',
  detached: true,
  stdio: ['ignore', log, log],
});
closeSync(log);
service.once('spawn', () => {
  console.log(service.pid);
  service.unref();
});
JS
)
printf '%s\n' "$pid" > "$pid_file"

for ((attempt = 0; attempt < 60; attempt++)); do
  kill -0 "$pid" 2>/dev/null || break
  if curl -qfsS --max-time 1 --cacert "$state/cert.pem" "$url/health" >/dev/null 2>&1 &&
    lsof -a -p "$pid" -nP -iTCP:8787 -sTCP:LISTEN >/dev/null; then
    openssl x509 -in "$state/cert.pem" -noout -fingerprint -sha256
    echo "Background service running at $url (PID $pid)."
    exit
  fi
  sleep 0.25
done

stop_service "$pid"
echo "Service failed to start. See $log_file" >&2
exit 1
