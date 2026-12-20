#!/usr/bin/env bash
# Install dirgha shell completions for bash, zsh, and/or fish.
#
# Usage:
#   scripts/install-completions.sh [bash|zsh|fish ...] [--home DIR] [--bin PATH]
#
# With no shell arguments, detects the current shell from $SHELL and installs
# that one (falling back to bash). Install locations:
#   bash  ${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/dirgha
#   zsh   $HOME/.zsh/completions/_dirgha
#   fish  ${XDG_CONFIG_HOME:-$HOME/.config}/fish/completions/dirgha.fish
#
# Set DIRGHA_BIN or pass --bin to choose the dirgha executable (default:
# `dirgha` on PATH). The script writes atomically and is safe to re-run.

set -euo pipefail

usage() {
  cat <<'EOF'
usage: install-completions.sh [bash|zsh|fish ...] [--home DIR] [--bin PATH]
  Installs dirgha completion scripts for the requested shells.
  With no shell names, installs for the shell in $SHELL (fallback: bash).
  --home DIR   Install under DIR instead of $HOME.
  --bin PATH   dirgha executable to invoke (default: $DIRGHA_BIN or dirgha).
EOF
}

home="${HOME}"
dirgha_bin="${DIRGHA_BIN:-dirgha}"
shells=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --home)
      if [ "$#" -lt 2 ]; then echo "install-completions: --home requires a directory" >&2; exit 2; fi
      home="$2"
      shift 2
      ;;
    --home=*)
      home="${1#--home=}"
      shift
      ;;
    --bin)
      if [ "$#" -lt 2 ]; then echo "install-completions: --bin requires a path" >&2; exit 2; fi
      dirgha_bin="$2"
      shift 2
      ;;
    --bin=*)
      dirgha_bin="${1#--bin=}"
      shift
      ;;
    bash|zsh|fish)
      shells+=("$1")
      shift
      ;;
    *)
      echo "install-completions: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "${#shells[@]}" -eq 0 ]; then
  detected="$(basename "${SHELL:-bash}")"
  case "$detected" in
    zsh|fish|bash) shells+=("$detected") ;;
    *) shells+=("bash") ;;
  esac
fi

data_home="${XDG_DATA_HOME:-$home/.local/share}"
config_home="${XDG_CONFIG_HOME:-$home/.config}"

install_one() {
  local shell="$1"
  local dest dir tmp
  case "$shell" in
    bash) dest="$data_home/bash-completion/completions/dirgha" ;;
    zsh)  dest="$home/.zsh/completions/_dirgha" ;;
    fish) dest="$config_home/fish/completions/dirgha.fish" ;;
    *) echo "install-completions: unsupported shell: $shell" >&2; return 2 ;;
  esac
  dir="$(dirname "$dest")"
  mkdir -p "$dir"
  tmp="$(mktemp "$dir/.dirgha-completion.XXXXXX")"
  if ! "$dirgha_bin" completion "$shell" > "$tmp"; then
    rm -f "$tmp"
    echo "install-completions: failed to generate $shell completion via '$dirgha_bin completion $shell'" >&2
    return 1
  fi
  if [ ! -s "$tmp" ]; then
    rm -f "$tmp"
    echo "install-completions: '$dirgha_bin completion $shell' produced empty output" >&2
    return 1
  fi
  mv "$tmp" "$dest"
  chmod 644 "$dest"
  echo "installed $shell completion: $dest"
  case "$shell" in
    zsh)
      echo "  add to ~/.zshrc if not already on fpath: fpath=(\"$home/.zsh/completions\" \$fpath)"
      ;;
    bash)
      echo "  bash-completion loads this automatically; otherwise add: source \"$dest\""
      ;;
    fish)
      echo "  fish loads this automatically on next shell start"
      ;;
  esac
}

for shell in "${shells[@]}"; do
  install_one "$shell"
done
