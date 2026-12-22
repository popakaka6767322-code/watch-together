#!/bin/sh
# Installs or updates watch-together on Ubuntu: Docker, the app, HTTPS via Caddy.
# Run as root from the repo folder:  ./install.sh [domain]
# Without a domain the site gets https://<server-ip>.sslip.io
set -eu
cd "$(dirname "$0")"
# first boot: unattended-upgrades may hold the apt lock, so wait for it
command -v docker >/dev/null || { apt-get -o DPkg::Lock::Timeout=900 update && apt-get -o DPkg::Lock::Timeout=900 install -y docker.io; }
IP=$(curl -4fsS https://api.ipify.org)
DOMAIN=${1:-$IP.sslip.io}
# secrets are created once and kept across updates
grep -q '^PROXY_SECRET=' .env 2>/dev/null || echo "PROXY_SECRET=$(openssl rand -hex 32)" >> .env
grep -q '^TURN_SECRET=' .env || echo "TURN_SECRET=$(openssl rand -hex 32)" >> .env
grep -q '^ADMIN_KEY=' .env || echo "ADMIN_KEY=$(openssl rand -hex 10)" >> .env
sed -i '/^TURN_HOST=/d' .env && echo "TURN_HOST=$DOMAIN" >> .env
TURN_SECRET=$(sed -n 's/^TURN_SECRET=//p' .env)

docker network create wt 2>/dev/null || true
docker build -t watch-together .
docker stop wt-app 2>/dev/null || true # lets the app save its rooms
docker rm -f wt-app wt-caddy wt-turn 2>/dev/null || true
docker run -d --name wt-app --network wt --restart unless-stopped --env-file .env -v wt-data:/data watch-together
docker run -d --name wt-caddy --network wt --restart unless-stopped -p 80:80 -p 443:443 -v wt-caddy:/data \
  caddy:2 caddy reverse-proxy --from "$DOMAIN" --to wt-app:3000
# voice chat relay for phones behind mobile NAT; it may not reach this server's own or private networks
docker run -d --name wt-turn --network host --restart unless-stopped coturn/coturn -n --listening-port=3478 \
  --min-port=49160 --max-port=49200 --external-ip="$IP" --realm="$DOMAIN" --use-auth-secret --static-auth-secret="$TURN_SECRET" \
  --fingerprint --no-cli --no-tls --no-dtls --no-multicast-peers --denied-peer-ip=0.0.0.0-0.255.255.255 \
  --denied-peer-ip=10.0.0.0-10.255.255.255 --denied-peer-ip=100.64.0.0-100.127.255.255 --denied-peer-ip=127.0.0.0-127.255.255.255 \
  --denied-peer-ip=169.254.0.0-169.254.255.255 --denied-peer-ip=172.16.0.0-172.31.255.255 --denied-peer-ip=192.168.0.0-192.168.255.255
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then ufw allow 3478 && ufw allow 49160:49200/udp; fi
echo "Готово: https://$DOMAIN"
echo "Страница администратора: https://$DOMAIN/admin"
echo "Ключ к ней (никому не показывайте): $(sed -n 's/^ADMIN_KEY=//p' .env)"
