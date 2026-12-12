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

# Who answers on the web ports 80/443? Normally Caddy. If nginx already runs there (for
# example for another website), the robot gets its own nginx site with a free Let's Encrypt
# certificate instead, and every existing nginx website keeps working.
WEB=caddy
PORTS="$(ss -ltnp 2>/dev/null | grep -E ':(80|443)\s' || true)"
if [ -n "$PORTS" ] && grep -qv caddy <<<"$PORTS"; then
  if grep -v '"nginx"' <<<"$PORTS" | grep -q .; then
    echo "$PORTS"
    die "another program (above) already uses web ports 80/443 on this server. Stop it first, or ask Claude for another setup."
  fi
  WEB=nginx
fi

if [ "$WEB" = caddy ] && ! command -v caddy >/dev/null; then
  say "Installing Caddy (gives the robot a secure https address)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi
if [ "$WEB" = nginx ]; then
  say "nginx already runs on this server: the robot gets its own nginx site (your other sites are not touched)"
  apt-get install -y certbot python3-certbot-nginx
  # A Caddy left over from an earlier try could grab the ports from nginx after a restart.
  if command -v caddy >/dev/null && ! systemctl is-active --quiet caddy; then systemctl disable caddy >/dev/null 2>&1 || true; fi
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
SITE_FILE="/etc/jakuzibot.site"
if [ ! -f "$SITE_FILE" ] && [ -f /etc/caddy/jakuzibot.site ]; then cp /etc/caddy/jakuzibot.site "$SITE_FILE"; fi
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
if [ "$WEB" = caddy ]; then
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
else
  if grep -q 'sites-enabled' /etc/nginx/nginx.conf 2>/dev/null; then
    CONF=/etc/nginx/sites-available/jakuzibot; LINK=/etc/nginx/sites-enabled/jakuzibot
  else
    CONF=/etc/nginx/conf.d/jakuzibot.conf; LINK=""
  fi
  remove_site() { rm -f "$CONF"; if [ -n "$LINK" ]; then rm -f "$LINK"; fi; }
  if [ ! -f "$CONF" ]; then
    LISTEN6=""; if [ -s /proc/net/if_inet6 ]; then LISTEN6="listen [::]:80;"; fi # only if this server has IPv6
    cat > "$CONF" <<EOF
# JakuziBot: its own site, only for $SITE. Other nginx websites on this server are not touched.
server {
    listen 80;
    $LISTEN6
    server_name $SITE;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
    if [ -n "$LINK" ]; then ln -sf "$CONF" "$LINK"; fi
  fi
  if ! nginx -t; then
    remove_site
    die "nginx did not accept the robot's site, so it was removed again. Your other nginx sites are unchanged."
  fi
  systemctl reload nginx
  if ! grep -q 'ssl_certificate' "$CONF"; then
    say "Getting a free HTTPS certificate for $SITE (Let's Encrypt)"
    if ! certbot --nginx -d "$SITE" --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
      remove_site; systemctl reload nginx || true
      die "could not get an HTTPS certificate for $SITE. Check that your Vultr firewall allows ports 80 and 443, then run this installer again."
    fi
  fi
fi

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
