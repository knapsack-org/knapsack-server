# Worker image of the Python benchmark (PLAN §6, P1; base from the Phase 0 spike, decisions D1).
#   pnpm build:agent
#   docker buildx build --build-context benchmark=<knapsack-benchmark-python checkout> \
#     --build-arg BENCHMARK_SHA=<sha from images/pins.json> -f images/worker-python/Dockerfile -t knapsack-worker-python .
# Run: `docker run <image>` with JOB_URI (+ AWS_REGION, endpoints, credentials; libs/contracts workerEnvSchema),
#      `docker run <image> describe` prints the catalog JSON (P6).
FROM node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS node

FROM python:3.15-slim@sha256:63bb298d2b7b88f176f51b5189f54ce6535c997682ea70885d2132f5d473a8a5
RUN pip install --no-cache-dir --only-binary=:all: numpy==2.5.5 scipy==1.18.1 psutil==7.2.2
# Node 26 links libatomic on arm64; the python slim base lacks it.
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# The package is pure Python: run it from source, no build backend needed.
COPY --from=benchmark src /opt/benchmark/src
COPY dist/agent.mjs /opt/agent/agent.mjs
ARG BENCHMARK_SHA=local
LABEL org.opencontainers.image.revision=$BENCHMARK_SHA \
      org.opencontainers.image.source=https://github.com/knapsack-org/knapsack-server
ENV BENCHMARK_ENV=python PYTHONPATH=/opt/benchmark/src PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 65534
ENTRYPOINT ["node", "/opt/agent/agent.mjs"]
