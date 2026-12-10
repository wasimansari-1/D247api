#!/usr/bin/env bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

echo "===================================================="
echo "  D247 KVM4 Production Server Installer"
echo "===================================================="

echo "[1/6] Installing system packages (Nginx, Redis, Certbot, UFW)..."
apt-get update -y
apt-get install -y curl git nginx redis-server certbot python3-certbot-nginx ufw
systemctl enable --now redis-server

echo "[2/6] Installing Node.js 20 LTS & PM2..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
npm install -g pm2

echo "[3/6] Installing D247 backend dependencies..."
cd /var/www/d247
npm install

echo "[4/6] Starting d247-engine on port 5005 with PM2..."
pm2 delete d247-engine >/dev/null 2>&1 || true
pm2 start server.js --name d247-engine
pm2 save
pm2 startup systemd -u root --hp /root >/dev/null 2>&1 || true

echo "[5/6] Configuring UFW Firewall..."
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable

echo "[6/6] Configuring Nginx reverse proxy for diamondapi.cc..."
cat << 'EOF' > /etc/nginx/sites-available/diamondapi.cc
upstream d247_backend {
    server 127.0.0.1:5005;
    keepalive 64;
}

server {
    listen 80;
    server_name diamondapi.cc www.diamondapi.cc;

    client_max_body_size 50M;

    gzip on;
    gzip_vary on;
    gzip_min_length 256;
    gzip_comp_level 5;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml image/svg+xml;

    location / {
        proxy_pass http://d247_backend;
        proxy_http_version 1.1;

        # WebSocket & Socket.IO Real-time streaming headers
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Live TV stream & odds feeds timeout fix
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        proxy_buffering off;
    }
}
EOF

ln -sf /etc/nginx/sites-available/diamondapi.cc /etc/nginx/sites-enabled/diamondapi.cc
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo ""
echo "===================================================="
echo "  D247 KVM4 Setup Complete!"
echo "===================================================="
pm2 status
echo ""
echo "NEXT STEP:"
echo "1. Point DNS A record for diamondapi.cc & www to this server IP (200.97.185.98)."
echo "2. After DNS updates, run SSL setup:"
echo "   certbot --nginx -d diamondapi.cc -d www.diamondapi.cc --non-interactive --agree-tos -m admin@diamondapi.cc --redirect"
echo "===================================================="
