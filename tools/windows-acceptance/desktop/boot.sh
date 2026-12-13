#!/usr/bin/env bash
# Fresh hosted Linux job only. No forwarding, tunnel, host socket or personal volume.
set -euo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == X64 ]]
[[ -c /dev/kvm && -c /dev/net/tun ]]
root="$RUNNER_TEMP/haven-guest"
proof="$RUNNER_TEMP/haven-desktop"
mkdir -p "$proof" "$root/out" "$root/storage"
[[ "$(df --output=avail -B1 "$root" | tail -1)" -gt 50000000000 ]]
cd "$root"
echo boot-preparation > "$proof/stage.txt"
# Microsoft Enterprise Evaluation media. Only the exact, pinned ISO is allowed.
case "$TARGET_WINDOWS" in
  11)
    media='888969d5-f34g-4e03-ac9d-1f9786c66749/26200.6584.250915-1905.25h2_ge_release_svc_refresh_CLIENTENTERPRISEEVAL_OEMRET_x64FRE_en-us.iso'
    expected=a61adeab895ef5a4db436e0a7011c92a2ff17bb0357f58b13bbc4062e535e7b9 ;;
  10)
    media='988969d5-f34g-4e03-ac9d-1f9786c66750/19045.2006.220908-0225.22h2_release_svc_refresh_CLIENTENTERPRISEEVAL_OEMRET_x64FRE_en-us.iso'
    expected=ef7312733a9f5d7d51cfa04ac497671995674ca5e1058d5164d6028f0938d668 ;;
  *) exit 2 ;;
esac
image='docker.io/dockurr/windows:6.06@sha256:16fd7c39a3e48bb946d29c59dc6015942e5b900a1fa5d7e5552053bfc48ee2ea'
echo acquiring-container > "$proof/stage.txt"
docker pull "$image"
echo acquiring-evaluation-iso > "$proof/stage.txt"
curl --retry 2 --connect-timeout 25 --max-time 1100 --fail --silent --show-error \
    --proto '=https' --location --proto-redir '=https' \
    "https://software-static.download.prss.microsoft.com/dbazure/$media" -o windows.iso
echo verifying-evaluation-iso > "$proof/stage.txt"
echo "$expected  windows.iso" | sha256sum --check -
printf '%s\n%s\n' "$expected" "$image" > "$proof/host-inputs.txt"
# An ephemeral credential for this one VM. Never pass a runner secret into Docker.
export PASSWORD="H$(openssl rand -hex 12)x9"
echo "::add-mask::$PASSWORD"
echo creating-disposable-vm > "$proof/stage.txt"
docker run --detach --name haven-qa --device /dev/kvm --device /dev/net/tun \
  --cap-add NET_ADMIN --stop-timeout 90 --env RAM_SIZE=8G --env CPU_CORES=3 \
  --env DISK_SIZE=64G --env DISK_FMT=qcow2 --env ALLOCATE=N \
  --env USERNAME=HavenQA --env PASSWORD --env "VERSION=${TARGET_WINDOWS}e" \
  --volume "$root/windows.iso:/custom.iso:ro" --volume "$root/storage:/storage" \
  --volume "$root/out:/shared" --volume "$root/oem:/oem:ro" "$image"
unset PASSWORD
trap 'docker stop -t 45 haven-qa >/dev/null || true' EXIT
echo waiting-for-desktop > "$proof/stage.txt"
for ((minute=0; minute<50; minute++)); do
  for ((tick=0; tick<6; tick++)); do
    if [[ -f out/HavenResults/status.json ]]; then
      echo guest-reported > "$proof/stage.txt"
      exit 0
    fi
    if [[ "$(docker inspect --format '{{.State.Running}}' haven-qa)" != true ]]; then
      echo guest-stopped > "$proof/stage.txt"
      break 2
    fi
    sleep 10
  done
  echo "Guest still running after $((minute+1)) minute(s)"
  # Avoid logging passwords, signed download tickets or guest strings.
  docker logs haven-qa 2>&1 | grep -iE 'installing windows|starting windows|booting windows|extracting|ready to use' |tail -3 | cut -c1-130 || :
done
echo "No completed guest lifecycle was received."
docker logs --tail 60 haven-qa 2>&1 |grep -viE 'passw|token|username|secret|https?://|credential|login' |cut -c1-160 || :
exit 1
