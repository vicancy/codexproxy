#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { echo "apply:wsl: $*" >&2; exit 1; }
dry_run=false
port=17777
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    --port=*) port=${arg#*=} ;;
    *) fail "Usage: $0 [--dry-run] [--port=17777]" ;;
  esac
done
[[ $port =~ ^[0-9]{1,5}$ ]] || fail "Invalid port: $port"

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
unit=codexproxy.service
property() { systemctl show "$unit" --property="$1" --value; }
healthy() {
  systemctl is-active --quiet "$unit" &&
    curl --noproxy '*' --max-time 2 -fs "http://127.0.0.1:$port/healthz" | grep -q '"ok":true'
}
restart() {
  sudo systemctl restart "$unit" || return 1
  for _ in {1..30}; do
    if healthy; then return 0; fi
    sleep 0.5
  done
  return 1
}

target=$(property WorkingDirectory)
[[ $target == /* && -f $target/src/index.js && ! -L $target/src && ! $target -ef . ]] ||
  fail "Expected a separate installed proxy directory, got: $target"
[[ $EUID != 0 && $(property User) == "$(id -un)" && -w $target/src ]] ||
  fail "Run as the WSL service user, not root."
exec 9<"$target/src"
flock -n 9 || fail "Another apply is running."
healthy || fail "Check $unit and the local port ($port) before applying."
node=$(readlink -f "/proc/$(property MainPID)/exe")
[[ -x $node && ${node##*/} == node ]] || fail "Cannot locate the running proxy's Node binary."
diff -q --strip-trailing-cr package-lock.json "$target/package-lock.json" >/dev/null ||
  fail "Dependency lock differs. Update the WSL dependencies separately before applying."

state="${XDG_STATE_HOME:-$HOME/.local/state}/codexproxy/apply"
stage=$(mktemp -d)
rollback=false
cleanup() {
  local rc=$?
  if $rollback; then
    echo "Apply failed. Restoring files from $backup" >&2
    for file in "${changed[@]}"; do
      if [[ -f $backup/$file ]]; then
        cp -p -- "$backup/$file" "$target/$file" || echo "Restore failed: $file" >&2
      elif cmp -s "$stage/$file" "$target/$file"; then
        rm -- "$target/$file" || echo "Could not remove new file: $file" >&2
      fi
    done
    restart || echo "Check $unit manually; recovery health check failed." >&2
  fi
  rm -rf -- "$stage"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# Stage just the proxy, using the installed dependencies. Never mirror the
# checkout or delete destination-only files, such as local tools and backups.
mkdir -p "$stage/src" "$stage/test" "$stage/before/src"
cp "$target/package.json" "$stage/"
ln -s "$target/node_modules" "$stage/node_modules"
cp test/{auth,claude,copilot,gemini,model-catalog,proxy,response-stream,sticky-high,telemetry}.test.js "$stage/test/"
changed=()
echo "Target: $target ($unit)"
for file in src/*.js; do
  [[ -f $file && ! -L $file && ! -L $target/$file ]] || fail "Not a regular source file: $file"
  sed 's/\r$//' "$file" > "$stage/$file"
  hash=$(git hash-object --stdin < "$stage/$file")
  echo "$hash $file" >> "$stage/manifest"
  if [[ -e $target/$file ]]; then
    [[ -f $target/$file ]] || fail "Not a regular destination file: $file"
    cp -p -- "$target/$file" "$stage/before/$file"
    current=$(sed 's/\r$//' "$stage/before/$file" | git hash-object --stdin)
    [[ $current != "$hash" ]] || continue
    # WSL's Git checkout may lag behind files already copied there.
    if ! grep -Fxqs "$current $file" "$state/last" &&
       [[ $current != "$(git rev-parse --verify -q "HEAD:$file" || true)" ]]; then
      fail "WSL has independent changes: $file. Compare and reconcile it first."
    fi
    echo "  update $file"
  else
    echo "  add    $file"
  fi
  changed+=("$file")
done
if (( ${#changed[@]} == 0 )); then echo "Already up to date; no restart."; exit 0; fi
(cd "$stage" && "$node" --check src/index.js && "$node" --test --test-reporter=dot test/*.test.js)
if $dry_run; then echo "Preview only; no files installed or services restarted."; exit 0; fi

sudo -v
# The tests or password prompt may have taken a while. Recheck before writing.
[[ $(property WorkingDirectory) == "$target" && ! -L $target/src ]] || fail "Service directory changed."
for file in "${changed[@]}"; do
  if [[ -f $stage/before/$file ]]; then
    [[ ! -L $target/$file ]] && cmp -s "$stage/before/$file" "$target/$file" ||
      fail "WSL file changed during apply: $file"
  else
    [[ ! -e $target/$file && ! -L $target/$file ]] || fail "WSL file appeared during apply: $file"
  fi
done
mkdir -p "$state"
backup=$(mktemp -d "$state/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
mkdir "$backup/src"
for file in "${changed[@]}"; do
  if [[ -f $stage/before/$file ]]; then cp -p -- "$stage/before/$file" "$backup/$file"; fi
done
echo "Backup: $backup"
rollback=true
for file in "${changed[@]}"; do
  install -m 0644 -- "$stage/$file" "$target/$file"
done
restart || fail "Restart or health check failed."
cp "$stage/manifest" "$backup/manifest"
mv "$backup/manifest" "$state/last"
rollback=false
echo "Applied ${#changed[@]} files. $unit is healthy."
