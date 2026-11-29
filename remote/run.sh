#!/usr/bin/env bash
# Start / stop the Lag Lab remote detector on the GPU box, detached.
#   ./run.sh           (re)start: stops a running copy first, waits until /health answers
#   ./run.sh stop
#   ./run.sh status
# pid file and log live in ~/lag-lab-remote. Env (MODEL, DTYPE, SIZE, THRESHOLD, PRESENCE, PRESENCE_QUERY) passes through.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$HOME/lag-lab-remote"
PY="$DIR/.venv/bin/python"
PIDFILE="$DIR/server.pid"
LOG="$DIR/server.log"
URL="http://127.0.0.1:8765/health"
export HF_HOME="${HF_HOME:-/lambda/nfs/drive/hf}"
export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-1}"   # weights are cached by setup.sh; don't phone home on start

running_pid() {
  [ -f "$PIDFILE" ] || return 1
  local pid; pid="$(cat "$PIDFILE")"
  # Only trust the pid if it is still our server (pids get reused).
  if kill -0 "$pid" 2>/dev/null && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "server.py"; then
    echo "$pid"; return 0
  fi
  return 1
}

stop() {
  local pid
  if pid="$(running_pid)"; then
    echo "stopping server (pid $pid)"
    kill "$pid"
    for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
    if kill -0 "$pid" 2>/dev/null; then echo "still running, sending KILL"; kill -9 "$pid"; fi
  else
    echo "server not running"
  fi
  rm -f "$PIDFILE"
}

case "${1:-start}" in
  stop) stop; exit 0 ;;
  status)
    if pid="$(running_pid)"; then echo "running (pid $pid)"; curl -s --max-time 2 "$URL" || true; echo; exit 0
    else echo "not running"; exit 1; fi ;;
  start|restart) ;;
  *) echo "usage: $0 [start|stop|status]"; exit 2 ;;
esac

stop
if command -v ss >/dev/null && ss -ltn 'sport = :8765' | grep -q 8765; then
  echo "port 8765 is taken by something else:"; ss -ltnp 'sport = :8765' || true; exit 1
fi

cd "$HERE"
echo "=== start $(date -Is) MODEL=${MODEL:-default} DTYPE=${DTYPE:-default} SIZE=${SIZE:-default} PRESENCE=${PRESENCE:-off}" >> "$LOG"
nohup "$PY" "$HERE/server.py" >> "$LOG" 2>&1 < /dev/null &
echo $! > "$PIDFILE"
echo "started pid $(cat "$PIDFILE"), log $LOG"

for _ in $(seq 1 180); do
  if curl -sf --max-time 2 "$URL" >/dev/null 2>&1; then
    echo "healthy: $(curl -s --max-time 2 "$URL")"; exit 0
  fi
  if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "server exited during startup; last log lines:"; tail -n 30 "$LOG"; rm -f "$PIDFILE"; exit 1
  fi
  sleep 1
done
echo "not healthy after 180 s; see $LOG"; exit 1
