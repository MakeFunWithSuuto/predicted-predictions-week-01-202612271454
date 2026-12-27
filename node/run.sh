#!/usr/bin/env bash
# Keeps one Solstice Odds Desk live trading bot running until the race window finishes.
# Launch detached: setsid -f ./run.sh
set -u
cd "$(dirname "$0")"
mkdir -p ../.race
exec 9>../.race/lock
flock -n 9 || { echo "solstice-odds-desk bot already running" >&2; exit 1; }
until node bot.mjs >>../.race/console.log 2>&1; do
  sleep 20
done
