#!/bin/sh
set +x
set -eu
umask 077
relay=https://bbbbb-relay-production.xxsang.workers.dev
site=https://bbbbb.app
store=auto

usage() {
  printf '%s\n' 'Usage: bootstrap.sh [--store auto|file|keychain|secret-service|manual | --stdin command [args...]]' >&2
  exit 2
}

if [ "${1:-}" = --stdin ]; then
  shift
  [ "$#" -gt 0 ] || usage
else
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --store) [ "$#" -ge 2 ] || usage; store=$2; shift 2 ;;
      *) usage ;;
    esac
  done
fi
case "$store" in auto|file|keychain|secret-service|manual) ;; *) usage ;; esac

user_home=${BBBBB_USER_HOME:-"$HOME"}
agent_name=
# Prefer the agent that is actually running this script; fall back to which
# agent directories exist only when no agent identifies itself. Otherwise a
# Claude Code run on a machine that also has ~/.codex installs into Codex.
if [ "$#" -gt 0 ]; then
  unset BBBBB_SOURCE_URL
elif [ -n "${AGENTS_SKILLS_DIR:-}" ]; then
  skills_root=$AGENTS_SKILLS_DIR
elif [ "${CLAUDECODE:-}" = 1 ]; then
  skills_root="${CLAUDE_CONFIG_DIR:-$user_home/.claude}/skills"
  agent_name=Claude
elif [ -n "${CODEX_HOME:-}" ]; then
  skills_root="$CODEX_HOME/skills"
  agent_name=Codex
elif [ -d "$user_home/.codex" ]; then
  skills_root="$user_home/.codex/skills"
  agent_name=Codex
elif [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  skills_root="$CLAUDE_CONFIG_DIR/skills"
  agent_name=Claude
elif [ -d "$user_home/.claude" ]; then
  skills_root="$user_home/.claude/skills"
  agent_name=Claude
elif [ -d "$user_home/.agents" ]; then
  skills_root="$user_home/.agents/skills"
else
  printf '%s\n' 'No supported shared agent skill directory was found. Ask for the host-specific shared skills path, set AGENTS_SKILLS_DIR to it, and retry.' >&2
  exit 1
fi

os=${BBBBB_INSTALL_OS:-}
if [ -z "$os" ]; then
  case "$(uname -s)" in
    Darwin) os=macos ;;
    Linux) os=linux ;;
    *) printf '%s\n' 'The bootstrap supports macOS and Linux. Use the Windows HTTP guide on native Windows.' >&2; exit 1 ;;
  esac
fi
case "$os" in
  macos) platform_label=Mac ;;
  linux) platform_label=Linux ;;
  *) usage ;;
esac

fail() { printf '%s\n' "$1" >&2; exit 1; }
ready() {
  printf '%s\n' 'HTTP alerts are ready.' 'Optional next steps: add the CLI command wrapper or connect another Source.'
  exit 0
}

temporary=$(mktemp -d "${TMPDIR:-/tmp}/bbbbb-setup.XXXXXX")
trap 'rm -rf "$temporary"' EXIT
trap 'exit 1' HUP INT TERM

install_skill() {
  target="$skills_root/bbbbb-notify"
  files='SKILL.md agents/openai.yaml references/cli.md scripts/send-http.sh'
  mkdir "$temporary/agents" "$temporary/references" "$temporary/scripts"
  for file in $files; do
    curl -qfsS --max-time 30 "$site/skills/bbbbb-notify/$file" -o "$temporary/$file" ||
      fail 'Allow HTTPS access to bbbbb.app, then retry.'
  done
  grep -q '^#!/bin/sh$' "$temporary/scripts/send-http.sh" || fail 'Invalid notification helper.'
  chmod 755 "$temporary/scripts/send-http.sh"
  for dir in "$target" "$target/agents" "$target/references" "$target/scripts"; do
    [ ! -L "$dir" ] && mkdir -p "$dir" 2>/dev/null ||
      fail 'Allow write access to the shared skills directory, then retry.'
  done
  for file in $files; do
    mv -f "$temporary/$file" "$target/$file" || fail 'Unable to update the notification skill.'
  done
}

account=${USER:-bbbbb}
source_file=${BBBBB_HTTP_SOURCE_FILE:-${XDG_CONFIG_HOME:-"$user_home/.config"}/bbbbb/http-source-url}
keychain_value() { /usr/bin/security find-generic-password -a "$account" -s bbbbb-http-source -w 2>/dev/null; }
service_value() { secret-tool lookup application bbbbb source http 2>/dev/null; }

saved_source() {
  if [ -n "${BBBBB_SOURCE_URL:-}" ]; then
    saved=$BBBBB_SOURCE_URL
  elif [ "$os" = macos ] && saved=$(keychain_value) && [ -n "$saved" ]; then
    return 0
  elif [ "$os" = linux ] && saved=$(service_value) && [ -n "$saved" ]; then
    return 0
  else
    [ ! -L "$source_file" ] && [ -f "$source_file" ] || return 1
    mode=$(stat -c %a "$source_file" 2>/dev/null || stat -f %Lp "$source_file")
    [ "$mode" = 600 ] || fail 'The bbbbb HTTP Source file must have mode 0600.'
    IFS= read -r saved < "$source_file" || true
    [ -n "$saved" ]
  fi
}

setup_test() {
  BBBBB_SOURCE_URL=$saved "$target/scripts/send-http.sh" --category activity --label Test \
    --work 'Setup test' --message 'bbbbb HTTP alerts are ready on this computer.'
}

if [ "$#" -gt 0 ]; then
  source_name='Backend alerts'
else
  source_name='Coding agent'
  if [ -n "$agent_name" ]; then source_name="$agent_name on $platform_label"; fi
  install_skill
  if saved_source; then
    status=0
    setup_test || status=$?
    [ "$status" -ne 0 ] || ready
    if [ "$status" -ne 22 ] || [ -n "${BBBBB_SOURCE_URL:-}" ]; then
      fail 'Existing Source test failed. Check access or replace the Source. No new Source was created.'
    fi
    printf '%s\n' 'The saved HTTP Source was rejected. Pairing a replacement now.'
  fi
fi

# The relay emits compact JSON. Only extract fixed-format strings from it.
field() { printf '%s\n' "$response" | sed -n 's/.*"'"$1"'":"\([^"]*\)".*/\1/p'; }
sessions="$relay/v2/add-source/sessions"
response=$(curl -qfsS --max-time 20 -H 'Content-Type: application/json' -H 'X-bbbbb-QR: terminal' \
  -d "{\"sourceName\":\"$source_name\"}" "$sessions") || fail 'Unable to start HTTP Source setup.'
id=$(field sessionId)
secret=$(field setupSecret)
code=$(field code)
printf '%s\n' "$id:$secret:$code" | grep -Eq '^[a-zA-Z0-9_-]{24}:[a-zA-Z0-9_-]{32}:[0-9]{3}-[0-9]{3}$' ||
  fail 'Invalid setup session.'
printf '%s\n' 'Step 2 · Approve its code'
# Turn the relay's double-width modules into a small local PNG. Keep the
# one-time claim out of process arguments, terminal logs and remote renderers.
qr=$(field terminalQR)
if [ -n "$qr" ] && command -v python3 >/dev/null 2>&1 &&
  printf '%s' "$qr" | python3 -I -c '
import struct, sys, zlib
rows = sys.stdin.buffer.read().decode("utf-8").split("\\n")
n = len(rows)
if not 29 <= n <= 185 or any(len(r) != 2*n or r[::2] != r[1::2] or set(r) - {" ", "█"} for r in rows):
    sys.exit(1)
scale = max(2, 280 // n)
def chunk(tag, body):
    return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))
pixels = b"".join((b"\0" + b"".join((b"\0" if x == "█" else b"\xff") * scale for x in row[::2])) * scale for row in rows)
header = struct.pack(">IIBBBBB", n*scale, n*scale, 8, 0, 0, 0, 0)
with open(sys.argv[1], "xb") as image:
    image.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))
' "$temporary/pair.png" 2>/dev/null; then
  printf 'Show this local QR image inline while waiting: %s/pair.png\n' "$temporary"
fi
printf 'Enter the six-digit code %s in Add Source on your iPhone.\nWaiting for approval…\n' "$code"

attempt=0
failures=0
while [ "$attempt" -lt 600 ]; do
  attempt=$((attempt + 1))
  sleep 1
  if ! response=$(printf 'Authorization: Bearer %s\n' "$secret" |
    curl -qfsS --max-time 20 -H @- "$sessions/$id"); then
    failures=$((failures + 1))
    [ "$failures" -le 3 ] || fail 'Setup cancelled, expired or unreachable.'
    continue
  fi
  failures=0
  case "$(field state)" in
    awaiting_approval|approved) continue ;;
    completed) break ;;
    *) fail 'Invalid setup response.' ;;
  esac
done
[ "$(field state)" = completed ] || fail 'Setup expired.'
saved=$(field sourceURL)
source_id=$(field sourceId)
key=${saved##*=}
printf '%s\n' "$source_id:$key" | grep -Eq '^[A-Za-z0-9_-]{16,128}:[A-Za-z0-9_-]{43}$' &&
  [ "$saved" = "$relay/v2/sources/$source_id/events?key=$key" ] &&
  [ "$(field method)" = http ] && printf '%s\n' "$response" | grep -q '"enabled":true' ||
  fail 'Invalid HTTP Source. No credential was stored.'

if [ "$#" -gt 0 ]; then
  status=$(printf 'url = "%s"\n' "$saved" |
    curl -qfs --max-time 20 --config - -o /dev/null -w '%{http_code}' \
      -H 'Content-Type: application/json' \
      -d '{"category":"activity","label":"Connected","work":"Setup","message":"Backend alerts connected"}') &&
    [ "$status" = 202 ] || fail 'Setup update failed. The command did not run.'
  printf '%s\n' "$saved" | "$@" >/dev/null 2>&1 ||
    fail 'Source approved but the command failed. Check for partial setup before retrying.'
  printf '%s\n' 'Source passed to command. Check each service with a test alert.'
  exit 0
fi

save_source() {
  if [ "$store" = manual ]; then
    printf 'HTTP Source URL shown once. Store privately.\n%s\n' "$saved"
    return
  fi
  if [ "$store" = keychain ] || { [ "$store" = auto ] && [ "$os" = macos ]; }; then
    case "$account" in
      *[!a-zA-Z0-9._-]*) return 1 ;;
    esac
    printf 'add-generic-password -U -a "%s" -s bbbbb-http-source -w "%s"\n' "$account" "$saved" |
      /usr/bin/security -i >/dev/null 2>&1 && [ "$(keychain_value)" = "$saved" ] && return 0
    [ "$store" = auto ] || return 1
  elif [ "$store" = secret-service ] || { [ "$store" = auto ] && [ "$os" = linux ]; }; then
    printf '%s' "$saved" | secret-tool store --label='bbbbb HTTP Source' application bbbbb source http >/dev/null 2>&1 &&
      [ "$(service_value)" = "$saved" ] && return 0
    [ "$store" = auto ] || return 1
  fi
  parent=$(dirname "$source_file")
  [ ! -L "$parent" ] && [ ! -L "$source_file" ] && { [ ! -e "$source_file" ] || [ -f "$source_file" ]; } || return 1
  mkdir -p "$parent" || return 1
  tmp=$(mktemp "$source_file.XXXXXX") || return 1
  printf '%s\n' "$saved" > "$tmp" && mv -f "$tmp" "$source_file" || { rm -f "$tmp"; return 1; }
}

save_source || fail 'Credential storage failed. Replace this Source in bbbbb before retrying.'
setup_test || fail 'Setup test failed. Retry the test before relying on this Source.'
ready
