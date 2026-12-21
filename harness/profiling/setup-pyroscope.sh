#!/usr/bin/env bash
set -euo pipefail

version=2.5.1
archive_sha256=65182f7e2caf15ffd7ed6f3493343957f3ba77215cc8b7d5ab0b08dea49c31e8
install_dir="$HOME/.local/opt/pyroscope-$version"
data_dir="$HOME/.glimmervoid/pyroscope"
unit_dir="$HOME/.config/systemd/user"

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "setup-pyroscope: only Linux x86_64 has a pinned Pyroscope checksum here" >&2
  exit 1
fi

if [ ! -x "$install_dir/pyroscope" ]; then
  download_dir=$(mktemp -d)
  trap 'rm -rf "$download_dir"' EXIT
  curl -fsSL -o "$download_dir/pyroscope.tar.gz" "https://github.com/grafana/pyroscope/releases/download/v$version/pyroscope_${version}_linux_amd64.tar.gz"
  echo "$archive_sha256  $download_dir/pyroscope.tar.gz" | sha256sum --check --quiet -
  mkdir -p "$install_dir"
  tar -xzf "$download_dir/pyroscope.tar.gz" -C "$install_dir" pyroscope
fi

mkdir -p "$data_dir/data" "$unit_dir/glimmervoid.service.d"

cat > "$unit_dir/glimmervoid-pyroscope.service" <<UNIT
[Unit]
Description=Pyroscope for Glimmervoid profiles, 127.0.0.1 only

[Service]
WorkingDirectory=$data_dir
ExecStart=$install_dir/pyroscope -target=all -architecture.storage=v1 -write-path=ingester -usage-stats.enabled=false -tracing.enabled=false -self-profiling.disable-push=true -server.http-listen-address=127.0.0.1 -server.http-listen-port=4040 -server.grpc-listen-address=127.0.0.1 -server.grpc-listen-port=9097 -memberlist.bind-addr=127.0.0.1 -memberlist.advertise-addr=127.0.0.1 -compactor.ring.instance-addr=127.0.0.1 -distributor.ring.instance-addr=127.0.0.1 -overrides-exporter.ring.instance-addr=127.0.0.1 -query-scheduler.ring.instance-addr=127.0.0.1 -store-gateway.sharding-ring.instance-addr=127.0.0.1 -query-frontend.instance-addr=127.0.0.1 -ingester.lifecycler.addr=127.0.0.1 -pyroscopedb.data-path=$data_dir/data -compactor.blocks-retention-period=168h
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT

cat > "$unit_dir/glimmervoid.service.d/profiling.conf" <<UNIT
[Service]
Environment=GLIMMERVOID_PYROSCOPE_URL=http://127.0.0.1:4040
UNIT

systemctl --user daemon-reload
systemctl --user enable --now glimmervoid-pyroscope.service
echo "Pyroscope runs at http://127.0.0.1:4040; glimmervoid.service sends it profiles from its next restart, if its binary was built with: node scripts/build.mjs --binary --profiling"
