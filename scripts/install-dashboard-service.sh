#!/usr/bin/env bash
set -euo pipefail
if [[ ${EUID} -ne 0 ]]; then echo "Run as root: sudo bash scripts/install-dashboard-service.sh"; exit 1; fi
PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_OWNER="$(stat -c '%U' "${PROJECT_DIR}")"
PROJECT_GROUP="$(stat -c '%G' "${PROJECT_DIR}")"
PROJECT_HOME="$(getent passwd "${PROJECT_OWNER}" | cut -d: -f6)"
NODE_BIN="${DASHBOARD_NODE_BIN:-}"
if [[ -z "${NODE_BIN}" && -d "${PROJECT_HOME}/.nvm/versions/node" ]]; then
  NODE_BIN="$(find "${PROJECT_HOME}/.nvm/versions/node" -path '*/bin/node' -type f -executable | sort -V | tail -n 1)"
fi
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "${NODE_BIN}" || ! -x "${NODE_BIN}" ]]; then echo "Install Node.js 24 or set DASHBOARD_NODE_BIN."; exit 1; fi
"${NODE_BIN}" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; new DatabaseSync(":memory:").close();'
escape_sed() { printf '%s' "$1" | sed 's/[&|\\]/\\&/g'; }
sed \
  -e "s|__PROJECT_DIR__|$(escape_sed "${PROJECT_DIR}")|g" \
  -e "s|__PROJECT_OWNER__|$(escape_sed "${PROJECT_OWNER}")|g" \
  -e "s|__PROJECT_GROUP__|$(escape_sed "${PROJECT_GROUP}")|g" \
  -e "s|__PROJECT_HOME__|$(escape_sed "${PROJECT_HOME}")|g" \
  -e "s|__NODE_BIN__|$(escape_sed "${NODE_BIN}")|g" \
  "${PROJECT_DIR}/deploy/codexproxy-dashboard.service" > /etc/systemd/system/codexproxy-dashboard.service
chmod 0644 /etc/systemd/system/codexproxy-dashboard.service
if [[ ! -f /etc/default/codexproxy-dashboard ]]; then
  printf '%s\n' '# Optional: Windows Codex home mounted in WSL, for session titles and turn counts.' \
    '# DASHBOARD_CODEX_HOME=/mnt/c/Users/YOUR_USER/.codex' \
    '# DASHBOARD_PORT=17779' > /etc/default/codexproxy-dashboard
fi
systemctl daemon-reload
systemctl enable --now codexproxy-dashboard.service
echo "Dashboard: http://localhost:17779 (port can be overridden in /etc/default/codexproxy-dashboard)."
echo "The proxy and bridge services are not restarted."
