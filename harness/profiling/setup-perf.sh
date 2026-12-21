#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  exec sudo "$0" "$@"
fi

perf_packages=(linux-tools-common "linux-tools-$(uname -r)")
if apt-cache policy linux-perf | grep -q 'Candidate: [0-9]'; then
  perf_packages=(linux-perf)
fi
apt-get install -y "${perf_packages[@]}"
echo 'kernel.perf_event_paranoid = 1' > /etc/sysctl.d/60-glimmervoid-perf.conf
sysctl --load /etc/sysctl.d/60-glimmervoid-perf.conf
echo "perf is ready: run harness/profiling/perf-record.sh as yourself."
