#!/usr/bin/env bash
set -euo pipefail

# Headless Ubuntu installer for TNoteTaker Storage Server (requires only Node 18+).
ROOT_SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="/opt/tnote-server"
DATA_DIR="${TNT_SERVER_DIR:-/var/lib/tnote-server}"
PORT="${TNT_SERVER_PORT:-47832}"

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

sudo mkdir -p "$APP_DIR/src" "$DATA_DIR"
sudo cp "$ROOT_SRC/src/storage.js" "$ROOT_SRC/src/tls.js" "$ROOT_SRC/src/server.js" "$APP_DIR/src/"
sudo chmod +x "$APP_DIR/src/server.js"

if command -v systemctl >/dev/null 2>&1; then
  sudo sed "s|/var/lib/tnote-server|$DATA_DIR|g; s|47832|$PORT|g" \
    "$ROOT_SRC/deploy/tnote-server.service" | sudo tee /etc/systemd/system/tnote-server.service >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl enable --now tnote-server
  sleep 2
  sudo journalctl -u tnote-server -n 15 --no-pager || true
else
  echo "systemd not found; start manually with:"
  echo "  node $APP_DIR/src/server.js --dir $DATA_DIR --port $PORT"
fi
