#!/bin/sh
# Installs or updates watch-together on Ubuntu: Docker, the app, HTTPS via Caddy.
# Run as root from the repo folder:  ./install.sh [domain]
# Without a domain the site gets https://<server-ip>.sslip.io
set -eu
cd "$(dirname "$0")"
# first boot: unattended-upgrades may hold the apt lock, so wait for it
command -v docker >/dev/null || { apt-get -o DPkg::Lock::Timeout=900 update && apt-get -o DPkg::Lock::Timeout=900 install -y docker.io; }
DOMAIN=${1:-$(curl -4fsS https://api.ipify.org).sslip.io}
# secrets are created once and kept across updates
grep -q '^PROXY_SECRET=' .env 2>/dev/null || echo "PROXY_SECRET=$(openssl rand -hex 32)" >> .env
grep -q '^ROOM_PASSWORD=' .env || echo "ROOM_PASSWORD=$(openssl rand -hex 5)" >> .env

docker network create wt 2>/dev/null || true
docker build -t watch-together .
docker rm -f wt-app wt-caddy 2>/dev/null || true
docker run -d --name wt-app --network wt --restart unless-stopped --env-file .env watch-together
docker run -d --name wt-caddy --network wt --restart unless-stopped -p 80:80 -p 443:443 -v wt-caddy:/data \
  caddy:2 caddy reverse-proxy --from "$DOMAIN" --to wt-app:3000
echo "Готово: https://$DOMAIN"
echo "Пароль для создания комнат: $(sed -n 's/^ROOM_PASSWORD=//p' .env)  (поменять: nano .env, затем ./install.sh)"
