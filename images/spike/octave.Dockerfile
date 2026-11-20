# Phase 0 spike (PLAN §16, decisions D1): latest GNU Octave on arm64 + amd64.
# conda-forge and Debian trixie stop at 9.4; Debian sid ships 11.3.0 for both architectures.
FROM debian:sid-slim@sha256:07a3205e8583fdff12d2b05bd030f50437e9fd340ee616df0c05dc77af75767b
RUN apt-get update \
 && apt-get install -y --no-install-recommends octave=11.3.0-1+b1 \
 && rm -rf /var/lib/apt/lists/*
CMD ["octave-cli", "--version"]
