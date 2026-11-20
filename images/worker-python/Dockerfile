# Worker image of the Python benchmark (PLAN §6, P1; base from the Phase 0 spike, decisions D1).
#   pnpm build:agent
#   docker buildx build --build-context benchmark=<knapsack-benchmark-python checkout> \
#     --build-arg BENCHMARK_SHA=<sha from images/pins.json> -f images/worker-python/Dockerfile -t knapsack-worker-python .
# Run: `docker run <image>` with JOB_URI (+ AWS_REGION, endpoints, credentials; libs/contracts workerEnvSchema),
#      `docker run <image> describe` prints the catalog JSON (P6).
FROM node:22-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS node

FROM python:3.15-slim@sha256:65a65fc7b30b06cb6df4930fd4650697cb23f4c2698ab81fc87e4b031bc36928
RUN pip install --no-cache-dir --only-binary=:all: numpy==2.5.5 scipy==1.18.1 psutil==7.2.2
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
