# ==============================================================================
# wondr Care · In-App Call CS — Docker & Stack Makefile
#
# Services (Main App + 4 Surroundings):
#   1. backend   (Main App)    -> Dockerfile
#   2. core-sim  (Surrounding) -> core-sim/Dockerfile
#   3. sfu       (Surrounding) -> sfu/Dockerfile
#   4. coturn    (Surrounding) -> coturn/Dockerfile
#   5. oracle    (Surrounding) -> container-registry.oracle.com/database/free:23.26.4.0-lite
# ==============================================================================

SHELL := /bin/sh

IMAGE_PREFIX      ?= wondr-cs
IMAGE_TAG         ?= latest
ORACLE_IMAGE      ?= container-registry.oracle.com/database/free:23.26.4.0-lite
COMPOSE_FILE      ?= docker-compose.yml
DOCKER_BUILD_ARGS ?=

BACKEND_IMAGE     := $(IMAGE_PREFIX)-backend:$(IMAGE_TAG)
CORE_SIM_IMAGE    := $(IMAGE_PREFIX)-core-sim:$(IMAGE_TAG)
SFU_IMAGE         := $(IMAGE_PREFIX)-sfu:$(IMAGE_TAG)
COTURN_IMAGE      := $(IMAGE_PREFIX)-coturn:$(IMAGE_TAG)

# Resolve SFU_ANNOUNCED_IP: honor non-empty value in .env or env, else detect host LAN IPv4 (fallback 127.0.0.1)
ENV_SFU_IP := $(shell [ -f .env ] && sed -n 's/^SFU_ANNOUNCED_IP=//p' .env | tail -n 1 | tr -d ' "\047\r')
DETECTED_LAN_IP := $(shell ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || (hostname -I 2>/dev/null | awk '{print $$1}'))
RESOLVED_SFU_IP := $(or $(SFU_ANNOUNCED_IP),$(ENV_SFU_IP),$(DETECTED_LAN_IP),127.0.0.1)

ENV_TURN_PEERS := $(shell [ -f .env ] && sed -n 's/^TURN_ALLOWED_PEER_IPS=//p' .env | tail -n 1 | tr -d ' "\047\r')
RESOLVED_TURN_PEERS := $(or $(TURN_ALLOWED_PEER_IPS),$(ENV_TURN_PEERS),$(if $(filter-out 127.0.0.1,$(RESOLVED_SFU_IP)),$(RESOLVED_SFU_IP),))

COMPOSE := IMAGE_PREFIX="$(IMAGE_PREFIX)" IMAGE_TAG="$(IMAGE_TAG)" ORACLE_IMAGE="$(ORACLE_IMAGE)" \
	SFU_ANNOUNCED_IP="$(RESOLVED_SFU_IP)" TURN_ALLOWED_PEER_IPS="$(RESOLVED_TURN_PEERS)" \
	docker compose -f $(COMPOSE_FILE)

DEV_STAFF_PASSWORD ?= DevPassword123!

.DEFAULT_GOAL := help

.PHONY: help \
	build build-all build-no-cache \
	build-backend build-core-sim build-sfu build-coturn pull-oracle \
	up up-build down down-volumes restart ps images config \
	up-oracle up-core-sim up-sfu up-coturn up-backend \
	logs logs-backend logs-core-sim logs-sfu logs-coturn logs-oracle \
	db-migrate db-status db-seed db-seed-staff \
	test typecheck

##@ Help
help: ## Show all available Docker build & stack commands
	@printf "\n\033[1mwondr Care · In-App Call CS — Docker Makefile\033[0m\n"
	@printf "Image prefix: \033[36m$(IMAGE_PREFIX):* ($(IMAGE_TAG))\033[0m | Detected SFU IP: \033[36m$(RESOLVED_SFU_IP)\033[0m\n"
	@awk 'BEGIN {FS = ":.*##"} \
		/^##@/ { printf "\n\033[1;33m%s\033[0m\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_-]+:.*?##/ { printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf "\n"

##@ Image Builds (Dedicated Per Service & All)
build: build-all ## Build all 4 custom Docker images (backend, core-sim, sfu, coturn)

build-all: build-backend build-core-sim build-sfu build-coturn ## Build all 4 custom Docker images sequentially

build-backend: ## [1] Build Main App image alone (Dockerfile)
	@echo "==> Building Main App image: $(BACKEND_IMAGE)"
	docker build $(DOCKER_BUILD_ARGS) -t $(BACKEND_IMAGE) -f Dockerfile .

build-core-sim: ## [2] Build Core Simulator surrounding image alone (core-sim/Dockerfile)
	@echo "==> Building Core Simulator image: $(CORE_SIM_IMAGE)"
	docker build $(DOCKER_BUILD_ARGS) -t $(CORE_SIM_IMAGE) -f core-sim/Dockerfile .

build-sfu: ## [3] Build Media Server SFU surrounding image alone (sfu/Dockerfile)
	@echo "==> Building Media Server SFU image: $(SFU_IMAGE)"
	docker build $(DOCKER_BUILD_ARGS) -t $(SFU_IMAGE) -f sfu/Dockerfile .

build-coturn: ## [4] Build Coturn STUN/TURN surrounding image alone (coturn/Dockerfile)
	@echo "==> Building Coturn image: $(COTURN_IMAGE)"
	docker build $(DOCKER_BUILD_ARGS) -t $(COTURN_IMAGE) -f coturn/Dockerfile ./coturn

pull-oracle: ## [5] Pull official Oracle Free DB surrounding image
	@echo "==> Pulling Oracle Free image: $(ORACLE_IMAGE)"
	docker pull $(ORACLE_IMAGE)

build-no-cache: ## Rebuild all 4 custom Docker images without cache
	$(MAKE) build-all DOCKER_BUILD_ARGS="--no-cache"

images: ## List built project Docker images and sizes
	@docker images --filter "reference=$(IMAGE_PREFIX)-*" --filter "reference=$(ORACLE_IMAGE)"

##@ Full Stack Lifecycle (docker-compose.yml)
up: ## Start all 5 services (+ auto schema migration) in background
	@[ -f .env ] || { echo "ERROR: .env not found. Copy .env.example to .env and fill DB_PASSWORD, JWT_SECRET, TURN_SECRET, SFU_API_KEY."; exit 1; }
	@echo "==> Starting full stack (SFU_ANNOUNCED_IP=$(RESOLVED_SFU_IP), TURN_ALLOWED_PEER_IPS=$(RESOLVED_TURN_PEERS))"
	$(COMPOSE) up -d

up-build: build-all up ## Build all 4 custom images, then start the full stack

down: ## Stop and remove containers (keeps Oracle DB volume)
	$(COMPOSE) down

down-volumes: ## Stop containers AND delete Oracle DB volume (clean slate)
	$(COMPOSE) down -v

restart: ## Restart all running stack containers
	$(COMPOSE) restart

ps: ## Show status and health of all stack containers
	$(COMPOSE) ps -a

config: ## Validate and render resolved docker-compose.yml configuration
	$(COMPOSE) config

##@ Individual Service Lifecycle
up-oracle: ## [5] Start only Oracle DB surrounding
	$(COMPOSE) up -d oracle

up-core-sim: ## [2] Start Core Simulator surrounding (+ Oracle & migrations)
	$(COMPOSE) up -d core-sim

up-sfu: ## [3] Start only Media Server SFU surrounding
	$(COMPOSE) up -d sfu

up-coturn: ## [4] Start only Coturn STUN/TURN surrounding
	$(COMPOSE) up -d coturn

up-backend: ## [1] Start Main CS Backend (+ its dependencies)
	$(COMPOSE) up -d backend

##@ Logs
logs: ## Tail logs from all services
	$(COMPOSE) logs -f

logs-backend: ## Tail logs from Main CS Backend
	$(COMPOSE) logs -f backend

logs-core-sim: ## Tail logs from Core Simulator
	$(COMPOSE) logs -f core-sim

logs-sfu: ## Tail logs from Media Server SFU
	$(COMPOSE) logs -f sfu

logs-coturn: ## Tail logs from Coturn STUN/TURN
	$(COMPOSE) logs -f coturn

logs-oracle: ## Tail logs from Oracle DB
	$(COMPOSE) logs -f oracle

##@ Database Migrations & Seeding (via Docker)
db-migrate: ## Apply pending V1..V4 SQL migrations against Oracle container
	$(COMPOSE) run --rm migrate

db-status: ## Show migration status (APPLIED / BASELINE / PENDING)
	$(COMPOSE) run --rm migrate bun scripts/migrate.ts --status

db-seed: ## Load full SIM + UJI dataset (db/00-run-all.sql) and re-apply V1..V4 migrations
	$(COMPOSE) run --rm migrate bun scripts/run-sql.ts db/00-run-all.sql
	$(COMPOSE) run --rm migrate

db-seed-staff: ## Create/reset dev staff logins (agent1, agent2, supervisor, admin @dev.local)
	$(COMPOSE) run --rm -e NODE_ENV=development -e DEV_STAFF_PASSWORD="$(DEV_STAFF_PASSWORD)" migrate bun scripts/seed-dev-staff.ts

##@ Local Quality Checks
typecheck: ## Run TypeScript typecheck locally via Bun
	bun run typecheck

test: ## Run full test suite locally via Bun
	bun test
