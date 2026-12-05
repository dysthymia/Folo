#!/bin/zsh

set -euo pipefail

readonly repo_dir="/Volumes/SSD/Dev/Code/Folo"
readonly base_compose_file="/Volumes/SSD/Dev/Code/docker/docker-compose.yml"
readonly override_compose_file="${repo_dir}/scripts/local-folo/docker-compose.override.yml"
readonly expected_config_mount="/etc/httpd/conf.d/local-folo.conf"
readonly expected_config_mapping="${repo_dir}/output/local-folo.conf->${expected_config_mount}"
readonly docker_info_timeout_seconds=15
readonly docker_open_file_restart_threshold=50000
readonly docker_services_pattern='^/Applications/Docker\.app/Contents/MacOS/com\.docker\.backend services$'
readonly docker_highfd_plist="/Users/yangtao/Library/LaunchAgents/com.local.docker.highfd.plist"
readonly direct_health_url="http://127.0.0.1:2240/"
readonly proxy_health_url="http://local.folo.is/"

docker_with_timeout() {
  # 所有 Docker 操作都必须有时限；同时终止 compose 插件子进程，避免定时任务永久卡住。
  # 使用 -c 避免 here document 在磁盘写满时还需要创建临时文件。
  /usr/bin/python3 -c '
import os
import signal
import subprocess
import sys

timeout = int(sys.argv[1])
process = subprocess.Popen(sys.argv[2:], start_new_session=True)
try:
    sys.exit(process.wait(timeout=timeout))
except subprocess.TimeoutExpired:
    print(f"Docker command timed out after {timeout} seconds", file=sys.stderr)
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()
    sys.exit(124)
' "$1" "${docker_bin}" "${@:2}"
}

docker_is_ready() {
  docker_with_timeout "${docker_info_timeout_seconds}" info >/dev/null 2>&1
}

docker_services_open_file_count() {
  local services_pid
  local open_file_count

  services_pid="$(pgrep -f "${docker_services_pattern}" | head -n 1 || true)"
  open_file_count=0
  if [[ -n "${services_pid}" ]]; then
    open_file_count="$(lsof -p "${services_pid}" 2>/dev/null | wc -l | tr -d '[:space:]')"
  fi

  print -r -- "${open_file_count}"
}

restart_docker_backend() {
  local highfd_service

  highfd_service="gui/$(id -u)/com.local.docker.highfd"
  # 登录后服务可能尚未载入；先补做 bootstrap，避免高描述符保护静默失效。
  if ! launchctl print "${highfd_service}" >/dev/null 2>&1; then
    [[ -f "${docker_highfd_plist}" ]] || return 1
    launchctl bootstrap "gui/$(id -u)" "${docker_highfd_plist}" >/dev/null 2>&1 || true
    launchctl print "${highfd_service}" >/dev/null 2>&1 || return 1
  fi

  if launchctl print "${highfd_service}" >/dev/null 2>&1; then
    print -r -- "Restarting Docker backend: $1."
    launchctl kickstart -k "${highfd_service}"
    return $?
  fi

  return 1
}

restart_docker_backend_for_fd_leak() {
  local open_file_count

  # CLOSED 连接泄漏接近上限时，普通 open 无法修复，需重启受 launchd 保活的 Docker 后端。
  open_file_count="$(docker_services_open_file_count)"
  if [[ "${open_file_count}" != <-> ]] || (( open_file_count < docker_open_file_restart_threshold )); then
    return 1
  fi
  restart_docker_backend "open files reached ${open_file_count}"
}

restart_unresponsive_docker_backend() {
  local backend_pid
  local elapsed

  # 两次探测失败仍可能只是冷启动；只重启已运行至少两分钟的托管后端。
  backend_pid="$(pgrep -f '^/Applications/Docker\.app/Contents/MacOS/com\.docker\.backend$' | head -n 1 || true)"
  [[ -n "${backend_pid}" ]] || return 1
  elapsed="$(ps -p "${backend_pid}" -o etime= | tr -d '[:space:]')"
  if [[ "${elapsed}" != *-* && "${elapsed}" != *:*:* ]]; then
    [[ "${elapsed}" == <->:<-> ]] || return 1
    (( 10#${elapsed%:*} >= 2 )) || return 1
  fi

  # 进程存在但 Docker API 无响应时，重新打开 GUI 不会重建卡住的引擎。
  restart_docker_backend "Docker API remained unresponsive after two probes"
}

wait_for_restarted_docker() {
  local deadline=$((SECONDS + 45))

  # 重启后等待引擎就绪，再在本轮恢复代理，避免额外中断十分钟。
  while (( SECONDS < deadline )); do
    if docker_is_ready; then
      return 0
    fi
    sleep 2
  done
  return 1
}

recover_docker() {
  if restart_docker_backend_for_fd_leak; then
    return
  fi
  /usr/bin/open -gja Docker >/dev/null 2>&1 || true
}

# Docker Desktop 可能晚于登录项启动；探测超时后主动唤醒，并让定时任务下一轮继续尝试。
docker_bin="$(command -v docker || true)"
if [[ -z "${docker_bin}" ]]; then
  exit 0
fi

if ! docker_is_ready; then
  recover_docker

  # 重启或唤醒后立即再试一次，避免正常恢复还要额外等待 600 秒。
  if ! docker_is_ready; then
    # 文件句柄正常也可能出现引擎假死，不能只唤醒 GUI 后直接退出。
    if ! restart_unresponsive_docker_backend || ! wait_for_restarted_docker; then
      exit 0
    fi
  fi
fi

# 即使代理暂时还能响应，也在描述符达到阈值时提前恢复，避免所有 Docker 本地域名一起中断。
if restart_docker_backend_for_fd_leak; then
  if ! docker_is_ready; then
    exit 0
  fi
fi

container_status="$(docker_with_timeout 15 inspect -f '{{.State.Status}}' jitashe-web 2>/dev/null || true)"
container_mounts="$(docker_with_timeout 15 inspect -f '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}' jitashe-web 2>/dev/null || true)"

# 容器或持久挂载缺失时先恢复基础代理层。
if [[ "${container_status}" != "running" ]] || ! print -r -- "${container_mounts}" | grep -Fqx "${expected_config_mapping}"; then
  docker_with_timeout 60 compose \
    -f "${base_compose_file}" \
    -f "${override_compose_file}" \
    up -d web
fi

# Folo 后端由独立 LaunchAgent 保活；后端未就绪时不要误重启 Docker。
if ! /usr/bin/curl -fsS --noproxy '*' -o /dev/null --max-time 8 "${direct_health_url}"; then
  exit 0
fi

# 进程和挂载都存在仍不代表端口转发健康，必须检查真实代理资源链。
if /usr/bin/curl -fsS --noproxy '*' -o /dev/null --max-time 8 "${proxy_health_url}"; then
  exit 0
fi

if restart_docker_backend_for_fd_leak; then
  # 后端重启后立即恢复容器，不额外等待下一个 600 秒周期。
  if docker_is_ready; then
    docker_with_timeout 60 compose \
      -f "${base_compose_file}" \
      -f "${override_compose_file}" \
      up -d web
  fi
else
  # 描述符正常时优先只重启代理容器，缩小对其他本地服务的影响。
  docker_with_timeout 45 restart jitashe-web >/dev/null
fi
