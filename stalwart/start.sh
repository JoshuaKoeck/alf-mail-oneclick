#!/bin/sh
# Stalwart waits in its setup wizard (bootstrap mode) until /etc/stalwart/config.json exists.
# That file only says where the data lives, so we write it ourselves on the first start:
# the server then starts normally, with its default listeners, and the panel configures
# everything else through the API with the recovery administrator.
set -e
CONFIG=/etc/stalwart/config.json
if [ ! -s "$CONFIG" ]; then
  echo '{"@type":"RocksDb","path":"/var/lib/stalwart/"}' > "$CONFIG"
  echo "start.sh: wrote $CONFIG (first start, setup wizard skipped)"
fi
exec /usr/local/bin/stalwart --config "$CONFIG"
