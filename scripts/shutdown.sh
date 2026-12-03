#!/usr/bin/env bash
# Stops what Cold and Dark started on macOS: the backend and the tunnel. (The Windows version is
# Shutdown.cmd.) Anything else on the same port is left alone.
#
#   scripts/shutdown.sh                stop the backend on the port in src/.env (or 3000)
#   scripts/shutdown.sh --port 3100    stop the one started with --port 3100

exec "$(cd "$(dirname "$0")" && pwd)/cold_and_dark.sh" --stop "$@"
