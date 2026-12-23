#!/usr/bin/env bash
#
# Bootstrap an Ubuntu Lightsail VM from this repository and deploy the stack.
# From a fresh VM, run:
#   curl -fsSL https://raw.githubusercontent.com/abhaysharma1/Tomato-Live/main/scripts/deploy-lightsail.sh | sudo bash
#
set -Eeuo pipefail

readonly REPOSITORY_URL="https://github.com/abhaysharma1/Tomato-Live.git"
readonly REPOSITORY_BRANCH="main"
readonly INSTALL_DIR="/opt/tomato-live"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${REPO_ROOT}/.env.production"
COMPOSE_FILE="${REPO_ROOT}/compose.production.yml"

log() {
  printf '[deploy] %s\n' "$*"
}

fail() {
  printf '[deploy] ERROR: %s\n' "$*" >&2
  exit 1
}

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    fail "Run with sudo: sudo bash scripts/deploy-lightsail.sh"
  fi
}

check_ubuntu() {
  if [[ ! -r /etc/os-release ]]; then
    fail "Cannot identify this operating system; Ubuntu 22.04/24.04 is required."
  fi

  # shellcheck disable=SC1091
  source /etc/os-release
  if [[ "${ID:-}" != "ubuntu" ]]; then
    fail "This script supports Ubuntu only (Lightsail Ubuntu LTS image recommended)."
  fi

}

ensure_repository_checkout() {
  if [[ -f "${COMPOSE_FILE}" && -f "${REPO_ROOT}/Dockerfile" ]]; then
    return
  fi

  log "Downloading Tomato Live from ${REPOSITORY_URL} (${REPOSITORY_BRANCH})."
  apt-get update
  apt-get install -y ca-certificates curl git

  if [[ -e "${INSTALL_DIR}" ]]; then
    if [[ ! -d "${INSTALL_DIR}/.git" ]]; then
      fail "${INSTALL_DIR} already exists and is not a Git checkout; move it aside manually."
    fi
    local existing_remote
    existing_remote="$(git -C "${INSTALL_DIR}" remote get-url origin 2>/dev/null || true)"
    if [[ "${existing_remote}" != "${REPOSITORY_URL}" ]]; then
      fail "${INSTALL_DIR} is a different repository; refusing to overwrite it."
    fi
    fail "${INSTALL_DIR} already contains the repository. Run its scripts/deploy-lightsail.sh directly."
  fi

  git clone --depth 1 --branch "${REPOSITORY_BRANCH}" \
    "${REPOSITORY_URL}" "${INSTALL_DIR}"
  exec bash "${INSTALL_DIR}/scripts/deploy-lightsail.sh"
}

install_docker() {
  if docker compose version >/dev/null 2>&1; then
    log "Docker Engine and Compose plugin are already available."
    systemctl enable --now docker
    return
  fi

  log "Installing Docker Engine from Docker's official Ubuntu apt repository."
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings

  if [[ ! -s /etc/apt/keyrings/docker.asc ]]; then
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
      -o /etc/apt/keyrings/docker.asc
  fi
  chmod a+r /etc/apt/keyrings/docker.asc

  local architecture codename
  architecture="$(dpkg --print-architecture)"
  # shellcheck disable=SC1091
  source /etc/os-release
  codename="${VERSION_CODENAME:-}"
  [[ -n "${codename}" ]] || fail "Ubuntu VERSION_CODENAME is missing."

  cat >/etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${codename}
Components: stable
Architectures: ${architecture}
Signed-By: /etc/apt/keyrings/docker.asc
EOF

  apt-get update
  apt-get install -y \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin
  systemctl enable --now docker
  docker compose version >/dev/null
}

generate_env_file() {
  if [[ -e "${ENV_FILE}" ]]; then
    log "Keeping existing ${ENV_FILE}; it will not be overwritten."
    return
  fi

  [[ -r /dev/tty ]] || fail "No interactive terminal; create ${ENV_FILE} first."
  [[ -x "$(command -v openssl || true)" ]] ||
    fail "openssl is required to generate deployment secrets."

  local db_password jwt_secret webhook_secret
  db_password="$(openssl rand -hex 32)"
  jwt_secret="$(openssl rand -hex 32)"
  webhook_secret="$(openssl rand -hex 32)"

  umask 077
  cat >"${ENV_FILE}" <<EOF
NODE_ENV=production
HOST=0.0.0.0
PORT=3000
LOG_LEVEL=info

POSTGRES_DB=tomato_live
POSTGRES_USER=tomato
POSTGRES_PASSWORD=${db_password}
DATABASE_URL=postgres://tomato:${db_password}@postgres:5432/tomato_live
REDIS_LOCATION_URL=redis://redis-location:6379/0
REDIS_QUEUE_URL=redis://redis-queue:6379/0

ENABLE_EVAL_ENDPOINTS=false
JWT_SECRET=${jwt_secret}
JWT_ISSUER=tomato-live
JWT_AUDIENCE=tomato-live-api
PAYMENT_WEBHOOK_SECRET=${webhook_secret}
PAYMENT_WEBHOOK_TOLERANCE_SECONDS=300

DISPATCH_RIDER_COOLDOWN_SECONDS=60
RATE_LIMIT_ENABLED=true
RATE_LIMIT_ACTOR_REQUESTS=120
RATE_LIMIT_WINDOW_SECONDS=60
RATE_LIMIT_LOCATION_REQUESTS=30
ETA_ROAD_MULTIPLIER=1.3
ETA_AVERAGE_SPEED_KPH=25

LLM_PROVIDER=nvidia-nim
NVIDIA_API_KEY=
NVIDIA_NIM_MODEL=qwen/qwen4-35b-a3b
SUPPORT_RESTAURANT_DELAY_SECONDS=900
SUPPORT_NO_RIDER_DELAY_SECONDS=120
SUPPORT_DELIVERY_DELAY_SECONDS=1800
SUPPORT_RIDER_RESPONSE_SECONDS=120
EOF
  chmod 600 "${ENV_FILE}"

  log "Created ${ENV_FILE} with generated database, JWT, and webhook secrets."
  log "Read the webhook secret from that root-only file to configure your webhook sender."
}

check_existing_env() {
  [[ -r "${ENV_FILE}" ]] || fail "Cannot read ${ENV_FILE}."
  if ! grep -Eq '^ENABLE_EVAL_ENDPOINTS=false$' "${ENV_FILE}"; then
    fail "ENABLE_EVAL_ENDPOINTS must be exactly false for this production deployment."
  fi
  if ! grep -Eq '^NODE_ENV=production$' "${ENV_FILE}"; then
    fail "NODE_ENV must be exactly production in ${ENV_FILE}."
  fi
  grep -Eq '^DATABASE_URL=postgres://.+' "${ENV_FILE}" ||
    fail "DATABASE_URL is missing in ${ENV_FILE}."
  grep -Eq '^REDIS_LOCATION_URL=redis://.+' "${ENV_FILE}" ||
    fail "REDIS_LOCATION_URL is missing in ${ENV_FILE}."
  grep -Eq '^REDIS_QUEUE_URL=redis://.+' "${ENV_FILE}" ||
    fail "REDIS_QUEUE_URL is missing in ${ENV_FILE}."
  grep -Eq '^JWT_SECRET=.{32,}$' "${ENV_FILE}" ||
    fail "JWT_SECRET must be at least 32 characters in ${ENV_FILE}."
  grep -Eq '^PAYMENT_WEBHOOK_SECRET=.+$' "${ENV_FILE}" ||
    fail "PAYMENT_WEBHOOK_SECRET is missing in ${ENV_FILE}."
  chmod 600 "${ENV_FILE}"
}

main() {
  require_root
  check_ubuntu
  ensure_repository_checkout
  SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
  ENV_FILE="${REPO_ROOT}/.env.production"
  COMPOSE_FILE="${REPO_ROOT}/compose.production.yml"
  cd "${REPO_ROOT}"

  log "Repository: ${REPO_ROOT}"
  log "Lightsail firewall must allow inbound TCP 80; no DNS record is needed."
  install_docker
  generate_env_file
  check_existing_env

  log "Validating the production Compose configuration."
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" config --quiet

  log "Building and starting the production stack."
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --build

  local public_ip api_container health attempt
  read -r -p "Lightsail static IPv4 (optional; used only to print URLs): " public_ip </dev/tty || true
  if [[ -n "${public_ip}" && ! "${public_ip}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    fail "Enter an IPv4 address or leave it blank."
  fi
  api_container="$(docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" ps -q api)"
  [[ -n "${api_container}" ]] || fail "Compose did not create the API container."

  log "Waiting up to 2 minutes for the API health check."
  health=""
  for attempt in $(seq 1 24); do
    health="$(docker inspect --format \
      '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' \
      "${api_container}" 2>/dev/null || true)"
    if [[ "${health}" == "healthy" ]]; then
      break
    fi
    if [[ "${health}" == "exited" || "${health}" == "unhealthy" ]]; then
      break
    fi
    sleep 5
  done

  if [[ "${health}" != "healthy" ]]; then
    docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" \
      logs --tail=100 migrate api worker caddy || true
    fail "API did not become healthy (last state: ${health:-unknown})."
  fi

  log "Checking the local HTTP ingress."
  for attempt in $(seq 1 24); do
    if curl --fail --silent --show-error --max-time 10 \
      "http://127.0.0.1/ready" >/dev/null 2>&1; then
      break
    fi
    if [[ "${attempt}" -eq 24 ]]; then
      docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" \
        logs --tail=100 caddy api || true
      fail "Local HTTP ingress check failed. Verify that port 80 is available."
    fi
    sleep 5
  done

  log "Deployment is healthy."
  if [[ -n "${public_ip}" ]]; then
    log "Health: http://${public_ip}/health"
    log "Readiness: http://${public_ip}/ready"
    log "API docs: http://${public_ip}/docs"
  else
    log "Use the Lightsail static IP: http://<STATIC-IP>/health, /ready, and /docs."
  fi
  log "Compose status:"
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" ps
  log "Evaluation endpoints remain disabled. No load/evaluator test was run."
  log "WARNING: static-IP access uses plain HTTP; do not send real credentials or payment data."
  log "Keep ${ENV_FILE} private; no generated secret was printed."
}

main "$@"
