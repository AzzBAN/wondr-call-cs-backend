# ==============================================================================
# wondr Care · In-App Call CS — Docker & GHCR Makefile
#
# Services (Main App + Surroundings):
#   1. backend   (Main App)    -> Dockerfile          -> ghcr.io/azzban/wondr-cs-backend
#   2. core-sim  (Surrounding) -> core-sim/Dockerfile -> ghcr.io/azzban/wondr-cs-core-sim
#   3. sfu       (Surrounding) -> sfu/Dockerfile      -> ghcr.io/azzban/wondr-cs-sfu
#   4. coturn    (Surrounding) -> coturn/Dockerfile   -> ghcr.io/azzban/wondr-cs-coturn
#   5. oracle    (Surrounding) -> container-registry.oracle.com/database/free:23.26.4.0-lite
#   6. mock      (Demo UI)     -> mock/Dockerfile     -> ghcr.io/azzban/wondr-cs-mock
#   7. rustfs    (Surrounding) -> rustfs/rustfs:1.0.7 (encrypted call recordings, docs/rustfs-setup.md)
# ==============================================================================

SHELL := /bin/sh

GHCR_OWNER        ?= azzban
IMAGE_PREFIX      ?= ghcr.io/$(GHCR_OWNER)/wondr-cs
IMAGE_TAG         ?= latest
ORACLE_IMAGE      ?= container-registry.oracle.com/database/free:23.26.4.0-lite
COMPOSE_FILE      ?= docker-compose.yml
OVERRIDE_FILE     := $(wildcard docker-compose.override.yml)
COMPOSE_FILES     := -f $(COMPOSE_FILE) $(if $(OVERRIDE_FILE),-f $(OVERRIDE_FILE),)
DOCKER_BUILD_ARGS ?=

BACKEND_IMAGE     := $(IMAGE_PREFIX)-backend:$(IMAGE_TAG)
CORE_SIM_IMAGE    := $(IMAGE_PREFIX)-core-sim:$(IMAGE_TAG)
SFU_IMAGE         := $(IMAGE_PREFIX)-sfu:$(IMAGE_TAG)
COTURN_IMAGE      := $(IMAGE_PREFIX)-coturn:$(IMAGE_TAG)
MOCK_IMAGE        := $(IMAGE_PREFIX)-mock:$(IMAGE_TAG)

# Resolve SFU_ANNOUNCED_IP: honor non-empty value in .env or env, else detect host LAN IPv4 (fallback 127.0.0.1)
ENV_SFU_IP := $(shell [ -f .env ] && sed -n 's/^SFU_ANNOUNCED_IP=//p' .env | tail -n 1 | tr -d ' "\047\r')
DETECTED_LAN_IP := $(shell ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || (hostname -I 2>/dev/null | awk '{print $$1}'))
RESOLVED_SFU_IP := $(or $(SFU_ANNOUNCED_IP),$(ENV_SFU_IP),$(DETECTED_LAN_IP),127.0.0.1)

ENV_TURN_PEERS := $(shell [ -f .env ] && sed -n 's/^TURN_ALLOWED_PEER_IPS=//p' .env | tail -n 1 | tr -d ' "\047\r')
RESOLVED_TURN_PEERS := $(or $(TURN_ALLOWED_PEER_IPS),$(ENV_TURN_PEERS),$(if $(filter-out 127.0.0.1,$(RESOLVED_SFU_IP)),$(RESOLVED_SFU_IP),))

COMPOSE := IMAGE_PREFIX="$(IMAGE_PREFIX)" IMAGE_TAG="$(IMAGE_TAG)" ORACLE_IMAGE="$(ORACLE_IMAGE)" \
	SFU_ANNOUNCED_IP="$(RESOLVED_SFU_IP)" TURN_ALLOWED_PEER_IPS="$(RESOLVED_TURN_PEERS)" \
	docker compose $(COMPOSE_FILES)

DEV_STAFF_PASSWORD ?= DevPassword123!

# Load test (scripts/load-calls.ts). Override any of these on the command line: make load-test LOAD_CALLS=50
LOAD_BACKEND        ?= http://127.0.0.1:3000
LOAD_LIVE_BACKEND   ?= https://wondr-api.azzban.my.id
LOAD_CALLS          ?= 20
LOAD_HOLD           ?= 30
LOAD_RAMP           ?= 10
LOAD_SFU            ?= 1
LOAD_CONSENT        ?= 0
LOAD_MEDIA          ?= 0
LOAD_MEDIA_PORT     ?= 5173
LOAD_MEDIA_PARALLEL ?= 10
LOAD_SETUP_PARALLEL ?= 20
LOAD_STALL_TIMEOUT  ?= 90
LOAD_MEDIA_BROWSERS ?= 0
LOAD_YES            ?= 0
LOAD_DRY_RUN        ?= 0
LOAD_ADMIN_EMAIL    ?= admin@dev.local
LOAD_ADMIN_PASSWORD ?= $(DEV_STAFF_PASSWORD)
LOAD_AGENT_PASSWORD ?= LoadTest\#12345
LOAD_FLAGS          := --backend $(LOAD_BACKEND) --calls $(LOAD_CALLS) --hold $(LOAD_HOLD) --ramp $(LOAD_RAMP) \
	$(if $(filter 1,$(LOAD_SFU)),--sfu,) $(if $(filter 1,$(LOAD_CONSENT)),--consent,) $(if $(filter 1,$(LOAD_MEDIA)),--media --media-port $(LOAD_MEDIA_PORT) --media-parallel $(LOAD_MEDIA_PARALLEL),) --setup-parallel $(LOAD_SETUP_PARALLEL) --stall-timeout $(LOAD_STALL_TIMEOUT) --media-browsers $(LOAD_MEDIA_BROWSERS) $(if $(filter 1,$(LOAD_YES)),--yes,)

.DEFAULT_GOAL := help

.PHONY: help \
	build build-all build-no-cache \
	build-backend build-core-sim build-sfu build-coturn build-mock \
	push push-all push-backend push-core-sim push-sfu push-coturn push-mock \
	release release-backend release-core-sim release-sfu release-coturn release-mock \
	pull pull-all pull-oracle \
	up up-build down down-volumes restart ps images config \
	up-oracle up-core-sim up-sfu up-coturn up-rustfs up-backend up-mock \
	logs logs-backend logs-core-sim logs-sfu logs-coturn logs-oracle logs-rustfs logs-mock \
	db-migrate db-status db-seed db-seed-staff \
	load-test load-test-smoke load-test-live load-test-live-smoke load-test-live-media load-test-live-media-smoke load-cleanup load-cleanup-live load-help \
	test typecheck

##@ Help
help: ## Show all available Docker build, GHCR push & stack commands
	@printf "\n\033[1mwondr Care · In-App Call CS — Docker & GHCR Makefile\033[0m\n"
	@printf "Registry prefix: \033[36m$(IMAGE_PREFIX)-* ($(IMAGE_TAG))\033[0m | Detected SFU IP: \033[36m$(RESOLVED_SFU_IP)\033[0m\n"
	@awk 'BEGIN {FS = ":.*##"} \
		/^##@/ { printf "\n\033[1;33m%s\033[0m\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_-]+:.*?##/ { printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf "\n"

##@ Image Builds (Dedicated Per Service & All)
build: build-all ## Build all 5 custom Docker images (backend, core-sim, sfu, coturn, mock)

build-all: build-backend build-core-sim build-sfu build-coturn build-mock ## Build all 5 custom Docker images sequentially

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

build-mock: ## [6] Build Interactive Mockup UI image alone (mock/Dockerfile)
	@echo "==> Building Mockup UI image: $(MOCK_IMAGE)"
	docker build $(DOCKER_BUILD_ARGS) -t $(MOCK_IMAGE) -f mock/Dockerfile .

build-no-cache: ## Rebuild all 5 custom Docker images without cache
	$(MAKE) build-all DOCKER_BUILD_ARGS="--no-cache"

images: ## List built project Docker images and sizes
	@docker images --filter "reference=$(IMAGE_PREFIX)-*" --filter "reference=wondr-cs-*" --filter "reference=$(ORACLE_IMAGE)"

##@ GHCR Registry Push & Pull (ghcr.io)
push: push-all ## Push all 5 built images to ghcr.io

push-all: push-backend push-core-sim push-sfu push-coturn push-mock ## Push all 5 built images to ghcr.io sequentially

push-backend: ## [1] Push Main App image to ghcr.io
	@echo "==> Pushing $(BACKEND_IMAGE)"
	docker push $(BACKEND_IMAGE)

push-core-sim: ## [2] Push Core Simulator image to ghcr.io
	@echo "==> Pushing $(CORE_SIM_IMAGE)"
	docker push $(CORE_SIM_IMAGE)

push-sfu: ## [3] Push Media Server SFU image to ghcr.io
	@echo "==> Pushing $(SFU_IMAGE)"
	docker push $(SFU_IMAGE)

push-coturn: ## [4] Push Coturn image to ghcr.io
	@echo "==> Pushing $(COTURN_IMAGE)"
	docker push $(COTURN_IMAGE)

push-mock: ## [6] Push Interactive Mockup UI image to ghcr.io
	@echo "==> Pushing $(MOCK_IMAGE)"
	docker push $(MOCK_IMAGE)

release: build-all push-all ## Build and push all 5 images to ghcr.io

release-backend: build-backend push-backend ## [1] Build and push Main App image alone

release-core-sim: build-core-sim push-core-sim ## [2] Build and push Core Simulator image alone

release-sfu: build-sfu push-sfu ## [3] Build and push Media Server SFU image alone

release-coturn: build-coturn push-coturn ## [4] Build and push Coturn image alone

release-mock: build-mock push-mock ## [6] Build and push Interactive Mockup UI image alone

pull: pull-all ## Pull all GHCR images + Oracle DB image (for server deployment)

pull-all: pull-oracle ## Pull all images declared in docker-compose.yml
	$(COMPOSE) pull

pull-oracle: ## [5] Pull official Oracle Free DB surrounding image
	@echo "==> Pulling Oracle Free image: $(ORACLE_IMAGE)"
	docker pull $(ORACLE_IMAGE)

##@ Full Stack Lifecycle (docker-compose.yml)
up: ## Start all services (+ auto schema migration) in background
	@[ -f .env ] || { echo "ERROR: .env not found. Copy .env.example to .env and fill DB_PASSWORD, JWT_SECRET, TURN_SECRET, SFU_API_KEY, RUSTFS_ACCESS_KEY/RUSTFS_SECRET_KEY (+ recording keys, docs/rustfs-setup.md)."; exit 1; }
	@echo "==> Starting full stack (SFU_ANNOUNCED_IP=$(RESOLVED_SFU_IP), TURN_ALLOWED_PEER_IPS=$(RESOLVED_TURN_PEERS))"
	$(COMPOSE) up -d

up-build: build-all up ## Build all 5 custom images, then start the full stack

down: ## Stop and remove containers (keeps Oracle DB volume)
	$(COMPOSE) down

down-volumes: ## Stop containers AND delete all volumes: Oracle DB, RustFS recordings, SFU recordings (clean slate)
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

up-rustfs: ## [7] Start RustFS recording storage + create the bucket (rustfs-init)
	# rustfs-init needs rustfs healthy first: --wait blocks until its healthcheck passes
	# (rustfs-init's depends_on: service_healthy enforces the same if run on its own).
	$(COMPOSE) up -d --wait rustfs
	$(COMPOSE) run --rm rustfs-init

up-backend: ## [1] Start Main CS Backend (+ its dependencies)
	$(COMPOSE) up -d backend

up-mock: ## [6] Start Interactive Mockup UI (+ backend & core-sim)
	$(COMPOSE) up -d mock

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

logs-rustfs: ## Tail logs from RustFS recording storage
	$(COMPOSE) logs -f rustfs

logs-mock: ## Tail logs from Interactive Mockup UI
	$(COMPOSE) logs -f mock

##@ Database Migrations & Seeding (via Docker)
db-migrate: ## Apply pending V1..V6 SQL migrations against Oracle container
	$(COMPOSE) run --rm migrate

db-status: ## Show migration status (APPLIED / BASELINE / PENDING)
	$(COMPOSE) run --rm migrate bun scripts/migrate.ts --status

db-seed: ## Load full SIM + UJI dataset (db/00-run-all.sql) and re-apply V1..V6 migrations
	$(COMPOSE) run --rm migrate bun scripts/run-sql.ts db/00-run-all.sql
	$(COMPOSE) run --rm migrate

db-seed-staff: ## Create/reset dev staff logins (agent1, agent2, supervisor, admin @dev.local)
	$(COMPOSE) run --rm -e NODE_ENV=development -e DEV_STAFF_PASSWORD="$(DEV_STAFF_PASSWORD)" migrate bun scripts/seed-dev-staff.ts

##@ Local Quality Checks
typecheck: ## Run TypeScript typecheck locally via Bun
	bun run typecheck

test: ## Run full test suite locally via Bun
	bun test

##@ Load Testing (concurrent calls, scripts/load-calls.ts)
load-test: ## Run N concurrent calls against LOAD_BACKEND (default local). Tune with LOAD_CALLS, LOAD_HOLD, LOAD_RAMP ...
	@LOAD_ADMIN_EMAIL='$(LOAD_ADMIN_EMAIL)' LOAD_ADMIN_PASSWORD='$(LOAD_ADMIN_PASSWORD)' LOAD_AGENT_PASSWORD='$(LOAD_AGENT_PASSWORD)' \
		bun run load:calls -- $(LOAD_FLAGS)

load-test-smoke: ## Quick sanity run: 3 calls, 20 s hold, 3 s ramp (local, or LOAD_BACKEND=...)
	@$(MAKE) --no-print-directory load-test LOAD_CALLS=3 LOAD_HOLD=20 LOAD_RAMP=3

load-test-live: ## Run the load test against the LIVE server (LOAD_LIVE_BACKEND, adds --yes). Same LOAD_* options
	@echo "==> LIVE load test against $(LOAD_LIVE_BACKEND): creates loadagent*@load.local staff and real calls there"
	@$(MAKE) --no-print-directory load-test LOAD_BACKEND=$(LOAD_LIVE_BACKEND) LOAD_YES=1

load-test-live-smoke: ## Smoke test on the LIVE server: 3 calls, 20 s hold, 3 s ramp, SFU transports
	@$(MAKE) --no-print-directory load-test-live LOAD_CALLS=3 LOAD_HOLD=20 LOAD_RAMP=3

load-test-live-media: ## LIVE test with REAL audio: every caller/agent is a WebRTC peer in headless Chrome (LOAD_MEDIA=1). Same LOAD_* options
	@$(MAKE) --no-print-directory load-test-live LOAD_MEDIA=1

load-test-live-media-smoke: ## 3 real-audio calls on the LIVE server (checks UDP reachability, ICE/DTLS and audio flow first)
	@$(MAKE) --no-print-directory load-test-live LOAD_MEDIA=1 LOAD_CALLS=3 LOAD_HOLD=20 LOAD_RAMP=3

load-cleanup: ## Deactivate all loadagent*@load.local agents on LOAD_BACKEND (ends their stuck calls). LOAD_DRY_RUN=1 only lists
	@LOAD_ADMIN_EMAIL='$(LOAD_ADMIN_EMAIL)' LOAD_ADMIN_PASSWORD='$(LOAD_ADMIN_PASSWORD)' \
		bun run load:calls -- --cleanup --backend $(LOAD_BACKEND) $(if $(filter 1,$(LOAD_YES)),--yes,) $(if $(filter 1,$(LOAD_DRY_RUN)),--dry-run,)

load-cleanup-live: ## Same as load-cleanup against the LIVE server (LOAD_LIVE_BACKEND, adds --yes)
	@echo "==> LIVE cleanup on $(LOAD_LIVE_BACKEND): deactivating loadagent*@load.local"
	@$(MAKE) --no-print-directory load-cleanup LOAD_BACKEND=$(LOAD_LIVE_BACKEND) LOAD_YES=1

load-help: ## Detailed help for the load test: every option, defaults, examples and caveats
	@printf "\n\033[1mLoad test: N concurrent calls (scripts/load-calls.ts)\033[0m\n"
	@printf "Runs N guest callers + N agents, each doing the full call path over REST + Socket.IO:\n"
	@printf "  guest session -> create call -> dispatch -> agent answers -> call sockets -> (consent) -> (SFU room + transports) -> hold -> end.\n"
	@printf "Prints p50/p95/max latency per step, call outcomes, and backend/SFU CPU+RSS (local targets only).\n"
	@printf "No real audio is sent: it measures API, signaling, DB, dispatch and SFU room/transport setup.\n"
	@printf "\n\033[1;33mTargets\033[0m\n"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-test" "N calls against LOAD_BACKEND (default $(LOAD_BACKEND))"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-test-smoke" "3 calls, hold 20 s, ramp 3 s"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-test-live" "same as load-test against LOAD_LIVE_BACKEND ($(LOAD_LIVE_BACKEND)), passes --yes"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-test-live-smoke" "3-call smoke test on the live server"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-test-live-media" "LIVE test with REAL audio (WebRTC peers in headless Chrome, LOAD_MEDIA=1)"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-test-live-media-smoke" "3 real-audio calls on the live server"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-cleanup" "deactivate all loadagent*@load.local on LOAD_BACKEND (LOAD_DRY_RUN=1 = list only)"
	@printf "  \033[36m%-24s\033[0m %s\n" "load-cleanup-live" "same against LOAD_LIVE_BACKEND, passes --yes"
	@printf "\n\033[1;33mOptions (make VAR=value)\033[0m\n"
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_CALLS" "$(LOAD_CALLS)" "Concurrent calls. Needs one agent per call (created as loadagent<i>@load.local)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_HOLD" "$(LOAD_HOLD)" "Seconds ALL calls stay up together; the timer starts once the last call connects."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_RAMP" "$(LOAD_RAMP)" "Seconds over which the call starts are spread (0 = all at once)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_SFU" "$(LOAD_SFU)" "1 = also create the mediasoup room + send/recv transports per side."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_CONSENT" "$(LOAD_CONSENT)" "1 = caller answers the recording consent prompt (GIVEN)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_MEDIA" "$(LOAD_MEDIA)" "1 = real WebRTC audio both ways (Chrome for Testing required; implies SFU transports)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_MEDIA_PORT" "$(LOAD_MEDIA_PORT)" "Local port of the media page; http://localhost:<port> must be in the server's CORS_ORIGINS."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_MEDIA_PARALLEL" "$(LOAD_MEDIA_PARALLEL)" "How many peers start their WebRTC connection at the same time (protects Chrome from overload)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_SETUP_PARALLEL" "$(LOAD_SETUP_PARALLEL)" "Agent accounts created/logged in at the same time before the calls start (setup speed)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_STALL_TIMEOUT" "$(LOAD_STALL_TIMEOUT)" "Seconds without any progress before the run aborts itself and cleans up (0 = never)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_MEDIA_BROWSERS" "$(LOAD_MEDIA_BROWSERS)" "Chrome processes hosting the peers (0 = auto, one per 25 calls). One Chrome opens one WebSocket handshake at a time and caps sockets/peer connections."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_BACKEND" "$(LOAD_BACKEND)" "Target API origin for load-test."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_LIVE_BACKEND" "$(LOAD_LIVE_BACKEND)" "Target API origin for load-test-live."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_YES" "$(LOAD_YES)" "1 = confirm a non-local target (required by the script; load-test-live sets it)."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_DRY_RUN" "$(LOAD_DRY_RUN)" "1 = load-cleanup only lists the load agents, changes nothing."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_ADMIN_EMAIL" "$(LOAD_ADMIN_EMAIL)" "ADMIN login used only to create/reuse the load agents."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_ADMIN_PASSWORD" "(default: DEV_STAFF_PASSWORD)" "Admin password. Prefer setting it in the environment, not on the command line."
	@printf "  \033[36m%-22s\033[0m %-34s %s\n" "LOAD_AGENT_PASSWORD" "(default: built-in)" "Password given to the loadagent* accounts."
	@printf "\n\033[1;33mExamples\033[0m\n"
	@printf "  make load-test-smoke                                  # local sanity check\n"
	@printf "  make load-test LOAD_CALLS=50 LOAD_HOLD=60 LOAD_RAMP=15\n"
	@printf "  make load-test-live-smoke                             # 3 calls on the live server\n"
	@printf "  make load-test-live LOAD_CALLS=20 LOAD_CONSENT=1\n"
	@printf "  make load-test-live-media-smoke                       # 3 calls with real audio\n"
	@printf "  make load-test-live-media LOAD_CALLS=30 LOAD_HOLD=60 LOAD_CONSENT=1   # real audio + recording pipeline\n"
	@printf "  make load-cleanup-live LOAD_DRY_RUN=1                 # list the load agents first\n"
	@printf "  make load-cleanup-live                                # then deactivate them\n"
	@printf "  LOAD_ADMIN_PASSWORD='...' make load-test-live LOAD_CALLS=30\n"
	@printf "\n\033[1;33mCaveats\033[0m\n"
	@printf "  - Live runs create loadagent*@load.local staff + real call records; those agents compete with real agents for dispatch.\n"
	@printf "    Prefer staging or a quiet window. Run make load-cleanup-live afterwards (soft-deactivates them; the next load test reactivates them).\n"
	@printf "  - Everything comes from one IP: raise RATE_LIMIT_GUEST_SESSION_PER_IP, RATE_LIMIT_STAFF_LOGIN_PER_IP and\n"
	@printf "    RATE_LIMIT_SIGNALING_HANDSHAKE_PER_IP on the server above ~30 calls (and put them back afterwards).\n"
	@printf "  - LOAD_MEDIA=1: all peers run in headless Chrome on THIS machine, so its CPU/RAM and its upload bandwidth (~40 kbit/s per leg,\n"
	@printf "    2 legs per call) are the limit; packet loss reported as \"uplink\" above a few %% is usually this machine, not the SFU.\n"
	@printf "    The SFU UDP range (SFU_RTC_PORT..) must be open from here; otherwise calls fail with \"media transport stuck\".\n"
	@printf "    LOAD_CONSENT=1 together with LOAD_MEDIA=1 also exercises recording (SFU Ogg + ffmpeg merge, encrypt, RustFS upload).\n"
	@printf "  - Ctrl+C stops cleanly: it ends the calls in flight, takes the agents offline and prints the errors. Press it twice to quit at once.\n"
	@printf "  - One agent handles one call at a time, so concurrency = number of agents = LOAD_CALLS.\n"
	@printf "  - CPU/memory sampling only works for a local target; watch the server (docker stats / monitoring) for live runs.\n"
	@printf "  - Exit code is non-zero when any call failed.\n\n"
