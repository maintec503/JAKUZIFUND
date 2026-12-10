#!/usr/bin/env bash
# JakuziBot installer for an Ubuntu or Debian server (for example a Vultr server).
# Run it as root:
#   curl -fsSL https://raw.githubusercontent.com/maintec503/JAKUZIFUND/main/bot/install.sh | bash
# Running it again updates the robot to the newest version and keeps your settings, trades and wallet.
set -euo pipefail

REPO="https://github.com/maintec503/JAKUZIFUND.git"
DIR="/opt/jakuzibot"
APP="$DIR/repo/bot"
SERVICE="jakuzibot"

say() { printf '\n\033[1;36m== %s ==\033[0m\n' "$1"; }
die() { printf '\n\033[1;31mStopped: %s\033[0m\n' "$1"; exit 1; }
ask() { local v; read -r "$@" v < /dev/tty || true; printf '%s' "$v"; }

[ "$(id -u)" -eq 0 ] || die "run this as root (in the Vultr console you are root; otherwise put sudo in front)."
command -v apt-get >/dev/null || die "this installer works on Ubuntu or Debian servers only."

say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git ca-certificates gnupg openssl iproute2 debian-keyring debian-archive-keyring apt-transport-https

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! command -v caddy >/dev/null; then
  say "Installing Caddy (gives the robot a secure https address)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

# Ports 80 and 443 must be free for Caddy (or already used by Caddy).
if ss -ltnp 2>/dev/null | grep -E ':(80|443)\s' | grep -vq caddy; then
  ss -ltnp | grep -E ':(80|443)\s' || true
  die "another program (above) already uses web ports 80/443 on this server. Stop it first, or ask Claude for another setup."
fi

say "Downloading the robot"
id "$SERVICE" >/dev/null 2>&1 || useradd --system --home-dir "$DIR" --shell /usr/sbin/nologin "$SERVICE"
mkdir -p "$DIR"
if [ -d "$DIR/repo/.git" ]; then
  git config --global --add safe.directory "$DIR/repo" || true
  git -C "$DIR/repo" fetch --depth 1 origin main
  git -C "$DIR/repo" reset --hard origin/main
else
  git clone --depth 1 "$REPO" "$DIR/repo"
fi
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund)

ENV_FILE="$APP/.env"
if [ ! -f "$ENV_FILE" ]; then
  say "Choose your robot panel password"
  echo "At least 12 characters. It protects your wallet, so make it hard to guess."
  echo "Press Enter without typing to have a strong password made for you."
  PW="$(ask -s -p 'Password: ')"; echo
  MADE=0
  if [ -z "$PW" ]; then PW="$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | cut -c1-20)"; MADE=1; fi
  while [ "${#PW}" -lt 12 ] || [[ "$PW" == *"'"* ]]; do
    echo "It must be at least 12 characters and contain no ' character."
    PW="$(ask -s -p 'Password: ')"; echo
  done
  umask 077
  cat > "$ENV_FILE" <<EOF
DASHBOARD_PASSWORD='$PW'
WALLET_PRIVATE_KEY=
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
HOST=127.0.0.1
PORT=3000
TRUST_PROXY=1
EOF
  if [ "$MADE" -eq 1 ]; then
    printf '\n\033[1;33mYour panel password is:  %s\033[0m\nWrite it down now. You can see it again with:  grep DASHBOARD_PASSWORD %s\n' "$PW" "$ENV_FILE"
  fi
fi
mkdir -p "$APP/data"
chown -R "$SERVICE:$SERVICE" "$DIR"
chmod 600 "$ENV_FILE"

say "Starting the robot (it restarts by itself if anything goes wrong)"
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=JakuziBot pump.fun robot
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE
WorkingDirectory=$APP
ExecStart=$(command -v node) src/server.js
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"

say "Setting up the secure web address"
SITE_FILE="/etc/caddy/jakuzibot.site"
if [ -f "$SITE_FILE" ]; then
  SITE="$(head -n1 "$SITE_FILE")"
else
  IP="$(curl -4 -fsS https://api.ipify.org || true)"
  [ -n "$IP" ] || die "could not find this server's public IP address."
  echo "If you own a domain name pointed at this server ($IP), type it (for example bot.example.com)."
  echo "Otherwise just press Enter to use a free address."
  SITE="$(ask -p 'Domain: ')"
  [ -n "$SITE" ] || SITE="${IP//./-}.sslip.io"
  echo "$SITE" > "$SITE_FILE"
fi
CADDYFILE="/etc/caddy/Caddyfile"
BLOCK="# JakuziBot
$SITE {
	reverse_proxy 127.0.0.1:3000
}"
if [ ! -f "$CADDYFILE" ] || grep -qE '^:80 \{' "$CADDYFILE"; then
  [ -f "$CADDYFILE" ] && cp "$CADDYFILE" "$CADDYFILE.before-jakuzibot"
  printf '%s\n' "$BLOCK" > "$CADDYFILE"
elif ! grep -q '# JakuziBot' "$CADDYFILE"; then
  printf '\n%s\n' "$BLOCK" >> "$CADDYFILE"
fi
caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
systemctl enable caddy >/dev/null
systemctl reload caddy 2>/dev/null || systemctl restart caddy

if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
fi

sleep 3
if systemctl is-active --quiet "$SERVICE"; then
  printf '\n\033[1;32mJakuziBot is running.\033[0m\n'
  printf 'Open it on your phone:  \033[1mhttps://%s\033[0m\n' "$SITE"
  echo "(The secure address can take a minute to start working the first time.)"
  echo "If it doesn't open, check that your Vultr firewall allows ports 80 and 443."
  echo
  echo "Useful commands:"
  echo "  journalctl -u $SERVICE -f     watch what the robot is doing"
  echo "  systemctl restart $SERVICE    restart it"
  echo "  run this installer again      update to the newest version"
else
  journalctl -u "$SERVICE" -n 30 --no-pager || true
  die "the robot did not start. The lines above say why."
fi
