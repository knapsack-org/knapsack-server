# Worker image of the MATLAB benchmark on GNU Octave (PLAN §6, P1; base from the Phase 0 spike, decisions D1).
#   pnpm build:agent
#   docker buildx build --build-context benchmark=<knapsack-benchmark-matlab checkout> \
#     --build-arg BENCHMARK_SHA=<sha from images/pins.json> -f images/worker-matlab/Dockerfile -t knapsack-worker-matlab .
# Run: `docker run <image>` with JOB_URI (+ AWS_REGION, endpoints, credentials; libs/contracts workerEnvSchema),
#      `docker run <image> describe` prints the catalog JSON (P6).
FROM node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS node

FROM debian:sid-slim@sha256:07a3205e8583fdff12d2b05bd030f50437e9fd340ee616df0c05dc77af75767b
# Only sid ships Octave 11.3 for arm64, and sid moves on: apt reads a fixed snapshot.debian.org date, so the pinned
# version stays installable. Bump DEBIAN_SNAPSHOT and the version together.
ARG DEBIAN_SNAPSHOT=20261120T000000Z
RUN rm -f /etc/apt/sources.list.d/debian.sources \
 && echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} sid main" > /etc/apt/sources.list \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends octave=11.3.0-1+b1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=benchmark run_benchmark.m benchmark_config.m /opt/benchmark/
COPY --from=benchmark src /opt/benchmark/src
COPY dist/agent.mjs /opt/agent/agent.mjs
ARG BENCHMARK_SHA=local
LABEL org.opencontainers.image.revision=$BENCHMARK_SHA \
      org.opencontainers.image.source=https://github.com/knapsack-org/knapsack-server
ENV BENCHMARK_ENV=matlab BENCHMARK_DIR=/opt/benchmark HOME=/tmp
USER 65534
ENTRYPOINT ["node", "/opt/agent/agent.mjs"]
