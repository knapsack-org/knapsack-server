# Phase 0 spike (PLAN §16, decisions D1): latest CPython with numpy/scipy wheels on arm64 + amd64.
FROM python:3.15-slim@sha256:65a65fc7b30b06cb6df4930fd4650697cb23f4c2698ab81fc87e4b031bc36928
RUN pip install --no-cache-dir --only-binary=:all: numpy==2.5.5 scipy==1.18.1
CMD ["python", "-c", "import sys, numpy, scipy; print(sys.version.split()[0], numpy.__version__, scipy.__version__)"]
