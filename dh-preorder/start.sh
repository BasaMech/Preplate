#!/usr/bin/env bash
# Launch the DH pre-order app (macOS / Linux).
#   ./start.sh            → http://localhost:8080
#   PORT=9000 ./start.sh  → a different port
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get it from https://nodejs.org (LTS), then run this again."
  exit 1
fi

echo "Node $(node --version)"
echo "Starting ${PWD}"
echo "Open http://localhost:${PORT:-8080}  ·  students on the same Wi-Fi: http://<this-machine-IP>:${PORT:-8080}"
echo "Press Ctrl+C to stop."
exec node server.js
