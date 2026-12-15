#!/usr/bin/env bash
set -euo pipefail
umask 077

seconds=30
with_js_names=0
for argument in "$@"; do
  case "$argument" in
    --js-names) with_js_names=1 ;;
    *) seconds="$argument" ;;
  esac
done

if ! command -v perf >/dev/null; then
  echo "perf-record: perf is not installed; run harness/profiling/setup-perf.sh first" >&2
  exit 1
fi

runtime_dropin_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/systemd/user/glimmervoid.service.d"
runtime_dropin="$runtime_dropin_dir/perf-maps.conf"
profile_dir="$HOME/.glimmervoid/profiles"
mkdir -p "$profile_dir"
profile_base="$profile_dir/$(date +%Y%m%dT%H%M%S)"
working_dir=$(systemctl --user show glimmervoid.service --property=WorkingDirectory --value)

service_pids() {
  local control_group
  control_group=$(systemctl --user show glimmervoid.service --property=ControlGroup --value)
  cat "/sys/fs/cgroup$control_group/cgroup.procs" 2>/dev/null || true
}

restore_service() {
  local mapped_pids
  mapped_pids=$(service_pids)
  rm -f "$runtime_dropin"
  systemctl --user daemon-reload
  systemctl --user restart glimmervoid.service
  for mapped_pid in $mapped_pids; do
    rm -f "/tmp/perf-$mapped_pid.map" "${working_dir:-$HOME}"/isolate-*-"$mapped_pid"-v8.log
  done
}

if [ "$with_js_names" = 1 ]; then
  mkdir -p "$runtime_dropin_dir"
  printf '[Service]\nEnvironment="NODE_OPTIONS=--perf-basic-prof-only-functions --interpreted-frames-native-stack"\n' > "$runtime_dropin"
  trap restore_service EXIT
  systemctl --user daemon-reload
  systemctl --user restart glimmervoid.service
  echo "glimmervoid.service restarted with perf maps; recording starts once it has run 20 s"
  sleep 20
fi

recorded_pid=$(systemctl --user show glimmervoid.service --property=MainPID --value)
if [ "$recorded_pid" = 0 ]; then
  echo "perf-record: glimmervoid.service is not running" >&2
  exit 1
fi

perf record -F 99 -g -p "$recorded_pid" -o "$profile_base.perf.data" -- sleep "$seconds"

kallsyms_arguments=()
if [ -t 0 ] && sudo cat /proc/kallsyms > "$profile_base.kallsyms"; then
  kallsyms_arguments=(--kallsyms "$profile_base.kallsyms")
fi
if [ "${#kallsyms_arguments[@]}" = 0 ]; then
  echo "perf-record: no root copy of /proc/kallsyms, so kernel frames stay unnamed" >&2
fi
perf script -i "$profile_base.perf.data" "${kallsyms_arguments[@]}" > "$profile_base.perf.txt"
rm -f "$profile_base.perf.data" "$profile_base.kallsyms"

if [ "$with_js_names" = 1 ]; then
  trap - EXIT
  restore_service
fi

echo "$profile_base.perf.txt"
echo "Open it in https://www.speedscope.app or https://profiler.firefox.com; both read the file inside the browser."
