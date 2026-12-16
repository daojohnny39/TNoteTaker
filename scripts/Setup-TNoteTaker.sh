#!/bin/bash
# TNoteTaker setup for Linux. One script, two files:
#   Install-TNoteTaker.sh  installs the latest version (GitHub's main branch) for someone
#                          who uses the app. The app then follows main.
#   Setup-TNoteTaker.sh    sets up a contributor: the same, plus their own branch to work on.
# Edit Setup-TNoteTaker.sh, then run `node scripts/make-installers.mjs`, which writes
# Install-TNoteTaker.sh from it with ROLE set to 'user'. `npm test` checks they match.
#
# Run in a terminal: `bash Setup-TNoteTaker.sh` (or `./Setup-TNoteTaker.sh`). It:
#   1. asks where to put the code, or offers a copy an earlier run set up
#   2. checks git, curl and tar, and installs Node.js 22+ in ~/.local if missing
#   3. uses whisper-server on PATH (building GPU support if build tools are ready), or
#      lets `npm run setup` fetch the prebuilt Linux CPU binary
#   4. signs in to GitHub when needed (for contributor branches or private clones)
#   5. clones the repo and checks out main (Install) or <github-name>-changes (Setup)
#   6. runs npm install, downloads Electron and the speech models (`npm run setup`)
#   7. adds a desktop launcher (`npm run linux-app`)
#
# No sudo is needed: Node.js, GitHub CLI (if needed), launcher scripts, and models all
# install under your home directory (~/.local).
#
# For a test or a scripted run, set TNT_SETUP_FOLDER to the folder for the code and
# TNT_SETUP_UNATTENDED=1. TNT_SETUP_APP_DIR and TNT_SETUP_BIN_DIR override where the
# .desktop file and `tnotetaker` launcher are written. TNT_SETUP_NO_HANDOFF=1 skips
# handing off to a newer Install-TNoteTaker.sh on main.

case "${BASH:-}" in
  */bash) ;;
  *) exec /bin/bash "$0" "$@" ;;
esac

set -u -o pipefail

# 'contributor' in Setup-TNoteTaker.sh, 'user' in Install-TNoteTaker.sh (see the top).
ROLE='contributor'
CONTRIBUTOR=0
[ "$ROLE" = contributor ] && CONTRIBUTOR=1

REPO='daojohnny39/TNoteTaker'
REPO_URL="https://github.com/$REPO.git"
OWNER='Johnny'
APP='TNoteTaker'
# Electron 45 needs Node.js 22.12 or later.
MIN_NODE='22.12.0'
WHISPER_TAG='b5454'

STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/TNoteTaker-setup"
LAST_CLONE_FILE="$STATE_DIR/last-clone.txt"
CLONING_FILE="$STATE_DIR/cloning.txt"
LOCK="$STATE_DIR/install.lock"
SELF_SUM=''
[ -f "$0" ] && SELF_SUM=$(cksum <"$0")

STEP_COUNT=7
[ "$CONTRIBUTOR" = 1 ] && STEP_COUNT=8
STEP=0
STEP_TITLE=''
WARNINGS=''
UNATTENDED=0
[ "${TNT_SETUP_UNATTENDED:-}" = 1 ] && UNATTENDED=1

CLONE=''
OTHER_CLONES=''
BRANCH=''
GIT=''
GH=''
GH_LOGIN=''
NODE=''
NPM=''
APP_PATH=''

export GIT_TERMINAL_PROMPT=0
export GCM_INTERACTIVE=never

# ---------------------------------------------------------------- output and questions

if [ -t 1 ]; then
  CYAN=$'\033[36m' GREEN=$'\033[32m' YELLOW=$'\033[33m' RED=$'\033[31m' GREY=$'\033[90m' RESET=$'\033[0m'
else
  CYAN='' GREEN='' YELLOW='' RED='' GREY='' RESET=''
fi

step() {
  STEP=$((STEP + 1))
  STEP_TITLE=$1
  printf '\n%s[%d/%d] %s%s\n' "$CYAN" "$STEP" "$STEP_COUNT" "$1" "$RESET"
}

info() { printf '  %s\n' "$1"; }

warn() {
  printf '  %s%s%s\n' "$YELLOW" "$1" "$RESET"
  WARNINGS="$WARNINGS$1"$'\n'
}

die() {
  printf '\n%sSetup stopped: %s%s\n' "$RED" "$1" "$RESET" >&2
  printf 'Fix that and run this script again. It picks up where it left off.\n' >&2
  [ -n "$STEP_TITLE" ] && printf '%s(For %s) In step %d: %s%s\n' "$GREY" "$OWNER" "$STEP" "$STEP_TITLE" "$RESET" >&2
  exit 1
}

ask() {
  [ "$UNATTENDED" = 1 ] && die "Setup needs an answer, but it's running unattended: $1"
  printf '%s' "$1"
  IFS= read -r REPLY </dev/tty || die "Couldn't read an answer from the keyboard."
}

ask_yes() {
  if [ "$UNATTENDED" = 1 ]; then
    [ -n "${2:-}" ] || [ -n "${3:-}" ] || die "Setup needs an answer, but it's running unattended: $1"
    if [ -n "${3:-}" ]; then [ "$3" = y ]; else [ "$2" = y ]; fi
    return
  fi
  local hint='[y/N]'
  [ "$2" = y ] && hint='[Y/n]'
  while true; do
    ask "  $1 $hint "
    case "$REPLY" in
      [Yy]*) return 0 ;;
      [Nn]*) return 1 ;;
      '') [ "$2" = y ]; return ;;
    esac
  done
}

# ---------------------------------------------------------------- helpers

version_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 }
    exit 0
  }'
}

clean_path() {
  local path=$1
  path=$(printf '%s' "$path" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  case "$path" in
    \"*\") path=${path#\"}; path=${path%\"} ;;
    \'*\') path=${path#\'}; path=${path%\'} ;;
  esac
  path=$(printf '%s' "$path" | sed 's/\\\(.\)/\1/g')
  # shellcheck disable=SC2088 # matches the literal "~/" someone typed
  case "$path" in
    '~') path=$HOME ;;
    '~/'*) path="$HOME/${path#\~/}" ;;
  esac
  case "$path" in
    /*) ;;
    *) path="$PWD/$path" ;;
  esac
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path=${path%/}; done
  printf '%s' "$path"
}

free_gb() {
  local dir=$1
  while [ ! -d "$dir" ]; do dir=$(dirname "$dir"); done
  df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }'
}

origin_url() {
  [ -f "$1/.git/config" ] || return 1
  awk '
    /^[[:space:]]*\[/ { origin = ($0 ~ /^[[:space:]]*\[remote "origin"\][[:space:]]*$/); next }
    origin && /^[[:space:]]*url[[:space:]]*=/ { sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:]]+$/, ""); print; exit }
  ' "$1/.git/config"
}

is_repo_url() {
  printf '%s\n' "$1" | grep -Eiq "^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)$REPO(\.git)?/?$"
}

is_our_clone() {
  local url
  url=$(origin_url "$1") && is_repo_url "$url"
}

usable_folder() {
  [ ! -e "$1" ] && return 0
  [ -d "$1" ] || return 1
  is_our_clone "$1" && return 0
  local entry
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    return 1
  done
  return 0
}

linux_arch() {
  case "$(uname -m)" in
    x86_64|amd64) printf 'x64' ;;
    aarch64|arm64) printf 'arm64' ;;
    *) return 1 ;;
  esac
}

launcher_clone() {
  local bin="${TNT_SETUP_BIN_DIR:-$HOME/.local/bin}/tnotetaker"
  [ -f "$bin" ] || return 0
  sed -n "s|^exec '[^']*' '\\(.*\\)/scripts/start\\.mjs' \"\\$@\"$|\\1|p" "$bin" 2>/dev/null | head -n 1
}

ensure_local_bin_on_path() {
  mkdir -p "$HOME/.local/bin"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) PATH="$HOME/.local/bin:$PATH"; export PATH ;;
  esac
}

# ---------------------------------------------------------------- 1. folder

find_existing_clones() {
  local script_dir
  {
    script_dir=$(cd "$(dirname "$0")" 2>/dev/null && pwd) && dirname "$script_dir"
    [ -f "$LAST_CLONE_FILE" ] && { cat "$LAST_CLONE_FILE"; echo; }
    launcher_clone
  } | while IFS= read -r dir; do
    [ -n "$dir" ] && is_our_clone "$dir" && printf '%s\n' "$dir"
  done | awk '!seen[$0]++'
}

check_folder() {
  local free
  free=$(free_gb "$1")
  if [ -n "$free" ] && [ "$free" -lt 3 ]; then
    ask_yes "Only $free GB is free on that drive. Setup needs about 3 GB. Use it anyway?" n || return 1
  fi
  return 0
}

select_clone_folder() {
  local existing first picked
  existing=$(find_existing_clones)

  if [ -n "${TNT_SETUP_FOLDER:-}" ]; then
    CLONE=$TNT_SETUP_FOLDER
    case "$CLONE" in /*) ;; *) CLONE="$PWD/$CLONE" ;; esac
    while [ "${#CLONE}" -gt 1 ] && [ "${CLONE%/}" != "$CLONE" ]; do CLONE=${CLONE%/}; done
    usable_folder "$CLONE" || die "$CLONE (TNT_SETUP_FOLDER) already exists and isn't a copy of $APP."
    OTHER_CLONES=$(printf '%s\n' "$existing" | grep -vxF "$CLONE" || true)
    return
  fi
  [ "$UNATTENDED" = 1 ] && die 'Set TNT_SETUP_FOLDER to the folder for the code when TNT_SETUP_UNATTENDED is on.'

  first=$(printf '%s\n' "$existing" | head -n 1)
  if [ -n "$first" ]; then
    info "Found a copy of $APP from before: $first"
    if ask_yes 'Use it? Setup brings it up to date and reuses what it already downloaded.' y; then
      CLONE=$first
      OTHER_CLONES=$(printf '%s\n' "$existing" | grep -vxF "$CLONE" || true)
      return
    fi
  fi

  while true; do
    info "$APP goes in a folder named $APP. Press Return to put it in $HOME/$APP,"
    info 'or enter a different parent folder and press Return.'
    ask '  Folder: '
    picked=$REPLY
    if [ -z "$(printf '%s' "$picked" | tr -d '[:space:]')" ]; then picked=$HOME; else picked=$(clean_path "$picked"); fi
    if [ -e "$picked" ] && [ ! -d "$picked" ]; then
      info "$picked isn't a folder."
      continue
    fi
    if is_our_clone "$picked"; then CLONE=$picked; else CLONE="${picked%/}/$APP"; fi
    if ! usable_folder "$CLONE"; then
      info "$CLONE already exists and isn't a copy of $APP. Pick a different folder."
      continue
    fi
    check_folder "$CLONE" || continue
    OTHER_CLONES=$(printf '%s\n' "$existing" | grep -vxF "$CLONE" || true)
    return
  done
}

save_last_clone() {
  [ "$UNATTENDED" = 1 ] && return
  mkdir -p "$STATE_DIR" && printf '%s' "$CLONE" >"$LAST_CLONE_FILE"
}

# ---------------------------------------------------------------- 2. tools & Node.js

setup_base_tools() {
  GIT=$(command -v git 2>/dev/null) || die 'git is missing. Install it with your package manager (e.g. `sudo apt install git`) and run this again.'
  command -v curl >/dev/null 2>&1 || die 'curl is missing. Install curl and run this again.'
  command -v tar >/dev/null 2>&1 || die 'tar is missing. Install tar and run this again.'
  info "Using $("$GIT" --version) at $GIT."
}

node_ok() {
  local version
  [ -n "$1" ] && [ -x "$1" ] && [ -x "$(dirname "$1")/npm" ] || return 1
  version=$("$1" --version 2>/dev/null | sed -n 's/^v\([0-9][0-9.]*\).*/\1/p')
  [ -n "$version" ] && version_ge "$version" "$MIN_NODE"
}

find_node() {
  local candidate
  for candidate in \
    "$(command -v node 2>/dev/null)" \
    "$HOME/.local/node/bin/node" \
    "$HOME/.local/bin/node" \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME/.volta/bin/node" \
    /usr/local/bin/node \
    /usr/bin/node; do
    if node_ok "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

install_node_user() {
  local arch sums line sum file url tmp dir
  arch=$(linux_arch) || die "Unsupported CPU architecture $(uname -m) for automatic Node.js install. Install Node.js $MIN_NODE+ yourself."
  command -v xz >/dev/null 2>&1 || die 'xz is missing (needed to unpack Node.js). Install xz-utils or Node.js 22.12+ yourself.'
  info "Downloading Node.js 22 LTS (linux-$arch) into ~/.local..."
  sums=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt) ||
    die "Couldn't reach nodejs.org to download Node.js."
  line=$(printf '%s\n' "$sums" | grep -E "node-v[0-9.]+-linux-${arch}\.tar\.xz$" | head -n 1)
  [ -n "$line" ] || die "Couldn't find a Node.js 22 linux-$arch release."
  sum=$(printf '%s' "$line" | awk '{ print $1 }')
  file=$(printf '%s' "$line" | awk '{ print $2 }')
  url="https://nodejs.org/dist/latest-v22.x/$file"

  tmp=$(mktemp -d)
  if ! curl -fsSL "$url" -o "$tmp/$file"; then
    rm -rf "$tmp"
    die "Downloading $file failed."
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$sum" "$tmp/$file" | sha256sum -c - >/dev/null || {
      rm -rf "$tmp"
      die "Checksum mismatch for $file."
    }
  fi
  mkdir -p "$HOME/.local"
  tar -xJf "$tmp/$file" -C "$HOME/.local" || {
    rm -rf "$tmp"
    die "Unpacking $file failed."
  }
  rm -rf "$tmp"
  dir="$HOME/.local/${file%.tar.xz}"
  ln -sfn "$dir" "$HOME/.local/node"
  ensure_local_bin_on_path
  ln -sfn "$HOME/.local/node/bin/node" "$HOME/.local/bin/node"
  ln -sfn "$HOME/.local/node/bin/npm" "$HOME/.local/bin/npm"
  ln -sfn "$HOME/.local/node/bin/npx" "$HOME/.local/bin/npx"
}

setup_node() {
  ensure_local_bin_on_path
  NODE=$(find_node || true)
  if [ -n "$NODE" ]; then
    info "Using Node.js $("$NODE" --version) at $NODE."
  else
    local old
    old=$(command -v node 2>/dev/null || true)
    [ -n "$old" ] && info "Node.js $("$old" --version 2>/dev/null) at $old is older than $MIN_NODE."
    install_node_user
    NODE="$HOME/.local/bin/node"
    node_ok "$NODE" || die "Installing Node.js into ~/.local failed."
    info "Installed Node.js $("$NODE" --version) at $NODE."
  fi
  NPM="$(dirname "$NODE")/npm"
  PATH="$(dirname "$NODE"):$PATH"
  export PATH
}

# ---------------------------------------------------------------- 3. whisper.cpp

setup_whisper() {
  local server
  server=$(command -v whisper-server 2>/dev/null || true)
  if [ -n "$server" ]; then
    info "Using whisper-server on PATH: $server"
    return
  fi

  # Build with CUDA or Vulkan in user space if the build toolchain is already present.
  if command -v cmake >/dev/null 2>&1 && { command -v c++ >/dev/null 2>&1 || command -v g++ >/dev/null 2>&1; }; then
    local gpu_flags='' backend=''
    if command -v nvcc >/dev/null 2>&1; then
      gpu_flags='-DGGML_CUDA=1'
      backend='CUDA'
    elif command -v glslc >/dev/null 2>&1 && [ -f /usr/include/vulkan/vulkan.h ] && [ -d /usr/include/spirv ]; then
      gpu_flags='-DGGML_VULKAN=1'
      backend='Vulkan'
    fi
    if [ -n "$gpu_flags" ]; then
      info "Building whisper-server ($WHISPER_TAG) with $backend support into ~/.local/bin..."
      local build_dir
      build_dir=$(mktemp -d)
      if "$GIT" clone --depth 1 --branch "$WHISPER_TAG" https://github.com/ggml-org/whisper.cpp.git "$build_dir/src" &&
        cmake -S "$build_dir/src" -B "$build_dir/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF "$gpu_flags" -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_BUILD_SERVER=ON &&
        cmake --build "$build_dir/build" --target whisper-server -j"$(nproc 2>/dev/null || echo 4)" &&
        install -m 755 "$build_dir/build/bin/whisper-server" "$HOME/.local/bin/whisper-server"; then
        rm -rf "$build_dir"
        info "Built whisper-server at $HOME/.local/bin/whisper-server."
        return
      fi
      rm -rf "$build_dir"
      warn 'Building GPU whisper-server failed; falling back to the prebuilt CPU build in npm run setup.'
    fi
  fi

  info 'whisper-server is not on PATH; `npm run setup` will fetch the prebuilt CPU build.'
  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
    info 'Tip: for GPU speed on your NVIDIA card, build whisper.cpp with CUDA or Vulkan and put whisper-server on PATH.'
  fi
}

# ---------------------------------------------------------------- 4. GitHub

git_can_read() {
  "$GIT" ls-remote --heads "$REPO_URL" main >/dev/null 2>&1
}

origin_works() {
  local ssh=${GIT_SSH_COMMAND:-}
  [ -n "$ssh" ] || ssh=$("$GIT" -C "$CLONE" config core.sshCommand 2>/dev/null || true)
  GIT_SSH_COMMAND="${ssh:-ssh} -o BatchMode=yes -o ConnectTimeout=10" \
    "$GIT" -C "$CLONE" ls-remote --heads origin >/dev/null 2>&1
}

require_gh() {
  [ -n "$GH" ] && return
  GH=$(command -v gh 2>/dev/null || true)
  if [ -n "$GH" ]; then return; fi

  local arch ver file url tmp
  arch=$(linux_arch) || die 'GitHub CLI (gh) is missing. Install gh and run this again.'
  arch=${arch/x64/amd64}
  info "Installing GitHub CLI (gh) into ~/.local..."
  ver=$(curl -fsSL https://api.github.com/repos/cli/cli/releases/latest | sed -n 's/.*"tag_name": *"v\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$ver" ] || die "Couldn't look up the latest GitHub CLI release."
  file="gh_${ver}_linux_${arch}.tar.gz"
  url="https://github.com/cli/cli/releases/download/v${ver}/${file}"
  tmp=$(mktemp -d)
  if ! curl -fsSL "$url" -o "$tmp/$file" || ! tar -xzf "$tmp/$file" -C "$tmp"; then
    rm -rf "$tmp"
    die "Installing GitHub CLI into ~/.local failed."
  fi
  ensure_local_bin_on_path
  install -m 755 "$tmp/gh_${ver}_linux_${arch}/bin/gh" "$HOME/.local/bin/gh"
  rm -rf "$tmp"
  GH="$HOME/.local/bin/gh"
}

gh_sign_in() {
  [ "$UNATTENDED" = 1 ] && die "Signing in to GitHub needs a browser, so it can't run unattended."
  info 'Sign in to GitHub in your browser.'
  "$GH" auth login --hostname github.com --git-protocol https --web </dev/tty ||
    die "GitHub sign-in didn't finish. Run this again to retry."
}

set_git_identity() {
  local name email id
  if [ -z "$("$GIT" config --global user.name 2>/dev/null || true)" ]; then
    name=$("$GH" api user --jq '.name // .login' 2>/dev/null || printf '%s' "$GH_LOGIN")
    "$GIT" config --global user.name "$name"
    info "Your commits will show the name $name."
  fi
  if [ -z "$("$GIT" config --global user.email 2>/dev/null || true)" ]; then
    id=$("$GH" api user --jq '.id' 2>/dev/null || true)
    if [ -n "$id" ]; then
      email="${id}+${GH_LOGIN}@users.noreply.github.com"
      "$GIT" config --global user.email "$email"
      info "Your commits will use GitHub's private email for you, $email."
    fi
  fi
}

connect_github() {
  local can_read=0
  if git_can_read; then can_read=1; fi
  if [ "$CONTRIBUTOR" = 0 ] && [ "$can_read" = 1 ]; then
    info "Git can already get $APP from GitHub."
    return
  fi
  if [ "$CONTRIBUTOR" = 0 ] && is_our_clone "$CLONE" && origin_works; then
    info "The copy at $CLONE can already get $APP from GitHub."
    return
  fi
  if [ "$CONTRIBUTOR" = 1 ] && [ "$UNATTENDED" = 1 ] && [ "$can_read" = 1 ]; then
    info "Git can already get $APP from GitHub."
    return
  fi

  require_gh
  while true; do
    "$GH" auth status --hostname github.com >/dev/null 2>&1 || gh_sign_in
    GH_LOGIN=$("$GH" api user --jq .login 2>/dev/null || true)
    [ -n "$GH_LOGIN" ] || die "Couldn't reach GitHub as the signed-in account."
    info "Signed in to GitHub as $GH_LOGIN."
    "$GH" auth setup-git --hostname github.com || die "Couldn't set git up to use the GitHub sign-in."

    if "$GH" api "repos/$REPO" --silent >/dev/null 2>&1; then
      info "$GH_LOGIN has access to $REPO."
      break
    fi
    local invite
    invite=$("$GH" api user/repository_invitations --jq ".[] | select(.repository.full_name == \"$REPO\") | .id" 2>/dev/null | head -n 1 || true)
    if [ -n "$invite" ]; then
      info "Accepting the invite to $REPO..."
      "$GH" api -X PATCH "user/repository_invitations/$invite" --silent >/dev/null 2>&1 && continue
    fi
    ask '  Press Return to check again, type d to use a different GitHub account, or q to stop: '
    case "$REPLY" in
      [Qq]*) die 'Setup stopped before getting the code. Run it again once you have access.' ;;
      [Dd]*) gh_sign_in ;;
    esac
  done
  [ "$CONTRIBUTOR" = 1 ] && set_git_identity
  git_can_read || die "Signed in to GitHub, but git still can't get $REPO. Run this again."
}

# ---------------------------------------------------------------- 5. code & branch

confirm_origin() {
  case "$(origin_url "$CLONE")" in https://*) return ;; esac
  origin_works && return
  "$GIT" -C "$CLONE" remote set-url origin "$REPO_URL" || die "Couldn't switch the copy at $CLONE to HTTPS."
  info 'Switched this copy from SSH to HTTPS, so it uses your GitHub sign-in.'
}

uncommitted() {
  [ -n "$("$GIT" -C "$CLONE" status --porcelain --untracked-files=no 2>/dev/null)" ]
}

get_code() {
  if is_our_clone "$CLONE"; then
    confirm_origin
    info 'Already cloned. Getting the latest from GitHub...'
    "$GIT" -C "$CLONE" fetch --prune origin || die 'git fetch failed. The messages above say why.'
    "$GIT" -C "$CLONE" fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main' ||
      die 'git fetch failed. The messages above say why.'
    if ! "$GIT" -C "$CLONE" rev-parse --verify --quiet HEAD >/dev/null || [ ! -f "$CLONE/.git/index" ]; then
      [ "$(cat "$CLONING_FILE" 2>/dev/null)" = "$CLONE" ] ||
        die "git can't tell which files the copy at $CLONE has. Delete or fix it, then run this again."
      info 'Finishing an earlier interrupted clone...'
      rm -f "$CLONE/.git/index.lock"
      "$GIT" -C "$CLONE" checkout --force -B main origin/main || die "Couldn't finish the copy. The messages above say why."
    fi
  else
    mkdir -p "$(dirname "$CLONE")" || die "Couldn't create $(dirname "$CLONE")."
    mkdir -p "$STATE_DIR" && printf '%s' "$CLONE" >"$CLONING_FILE"
    "$GIT" clone --branch main "$REPO_URL" "$CLONE" || die 'git clone failed. The messages above say why.'
  fi
  rm -f "$CLONING_FILE"
}

set_latest_version() {
  local current where counts behind ahead
  current=$("$GIT" -C "$CLONE" branch --show-current)
  if [ "$current" != main ]; then
    if [ -n "$current" ]; then where="the $current branch"; else where='a detached commit'; fi
    if uncommitted; then
      warn "The copy at $CLONE is on $where and has uncommitted changes, so it stays there."
      BRANCH=$current
      return
    fi
    if ! ask_yes "The copy at $CLONE follows $where, not main (the latest version). Switch it to main?" n n; then
      info "Kept it on $where."
      BRANCH=$current
      return
    fi
    if "$GIT" -C "$CLONE" rev-parse --verify --quiet refs/heads/main >/dev/null; then
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore main
    else
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore --no-track -b main origin/main
    fi || die "Couldn't switch the copy to main."
    info 'Switched it to main.'
  fi

  { "$GIT" -C "$CLONE" config branch.main.remote origin && "$GIT" -C "$CLONE" config branch.main.merge refs/heads/main; } ||
    die "Couldn't set main to follow GitHub."
  counts=$("$GIT" -C "$CLONE" rev-list --left-right --count origin/main...HEAD) || die "Couldn't compare main with GitHub's copy."
  behind=$(printf '%s' "$counts" | awk '{ print $1 }')
  ahead=$(printf '%s' "$counts" | awk '{ print $2 }')
  if [ "$ahead" != 0 ]; then
    warn "This copy's main has $ahead commit(s) that aren't on GitHub."
  elif [ "$behind" != 0 ] && uncommitted; then
    warn "GitHub has $behind newer commit(s), but this copy has uncommitted changes."
  elif [ "$behind" != 0 ]; then
    "$GIT" -C "$CLONE" merge --ff-only --no-overwrite-ignore --quiet origin/main || die "Couldn't update the copy."
    info "Updated it to the latest version ($behind new commit(s))."
  else
    info 'It has the latest version.'
  fi
  BRANCH=main
}

set_contributor_branch() {
  if [ -z "$GH_LOGIN" ]; then
    BRANCH=$("$GIT" -C "$CLONE" branch --show-current)
    return
  fi
  local can_push
  can_push=$("$GH" api "repos/$REPO" --jq '.permissions.push // false' 2>/dev/null || echo false)
  if [ "$can_push" != true ]; then
    set_latest_version
    return
  fi

  local branch current where counts behind ahead own
  branch=$(printf '%s-changes' "$(printf '%s' "$GH_LOGIN" | tr '[:upper:]' '[:lower:]')")
  current=$("$GIT" -C "$CLONE" branch --show-current)
  if [ "$current" != "$branch" ]; then
    if uncommitted; then
      where=${current:-a detached commit}
      die "The code at $CLONE has uncommitted changes on $where, so setup can't switch it to $branch."
    fi
    if "$GIT" -C "$CLONE" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore "$branch"
    elif "$GIT" -C "$CLONE" rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null; then
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore -b "$branch" --track "origin/$branch"
    else
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore --no-track -b "$branch" origin/main
    fi || die "Couldn't check out $branch."
  fi

  if ! "$GIT" -C "$CLONE" rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null; then
    own=$("$GIT" -C "$CLONE" rev-list --count origin/main..HEAD)
    if [ "$own" != 0 ]; then
      warn "$branch isn't on GitHub, and it has commits that aren't on main. Run git push --set-upstream origin $branch when ready."
      BRANCH=$branch
      return
    fi
    "$GIT" -C "$CLONE" push --set-upstream origin "$branch" || die "Couldn't push $branch to GitHub."
    info "Pushed $branch to GitHub."
    BRANCH=$branch
    return
  fi

  "$GIT" -C "$CLONE" branch "--set-upstream-to=origin/$branch" >/dev/null 2>&1 || true
  counts=$("$GIT" -C "$CLONE" rev-list --left-right --count "origin/$branch...HEAD") || die "Couldn't compare $branch with GitHub."
  behind=$(printf '%s' "$counts" | awk '{ print $1 }')
  ahead=$(printf '%s' "$counts" | awk '{ print $2 }')
  if [ "$behind" != 0 ] && [ "$ahead" != 0 ]; then
    warn "Your $branch and the one on GitHub have both changed. Run git pull, then git push."
  elif [ "$ahead" != 0 ]; then
    warn "$ahead commit(s) on $branch aren't on GitHub yet."
  elif [ "$behind" != 0 ] && ! uncommitted; then
    "$GIT" -C "$CLONE" merge --ff-only --no-overwrite-ignore --quiet "origin/$branch" || die "Couldn't update $branch."
    info "Brought $branch up to date with GitHub."
  else
    info "$branch is on GitHub and up to date."
  fi
  BRANCH=$branch
}

carry_on_with_newer_installer() {
  [ "$CONTRIBUTOR" = 1 ] && return
  local installer="$CLONE/scripts/Install-TNoteTaker.sh"
  [ "${TNT_SETUP_NO_HANDOFF:-}" = 1 ] && return
  [ "$BRANCH" = main ] && [ -f "$installer" ] || return
  [ "$("$GIT" -C "$CLONE" rev-parse HEAD)" = "$("$GIT" -C "$CLONE" rev-parse origin/main)" ] || return
  [ -n "$SELF_SUM" ] && [ "$(cksum <"$installer")" = "$SELF_SUM" ] && return
  info 'The latest version comes with a different version of this installer. Carrying on with that one...'
  export TNT_SETUP_FOLDER="$CLONE" TNT_SETUP_NO_HANDOFF=1
  exec /bin/bash "$installer"
}

# ---------------------------------------------------------------- 6. app

copy_earlier_downloads() {
  local other file name
  rm -f "$CLONE"/models/*.part
  [ -n "$OTHER_CLONES" ] || return 0
  while IFS= read -r other; do
    [ -n "$other" ] && [ -d "$other/models" ] || continue
    for file in "$other"/models/*; do
      name=$(basename "$file")
      [ -f "$file" ] || continue
      case "$name" in *.part) continue ;; esac
      [ -e "$CLONE/models/$name" ] && continue
      info "Copying models/$name from $other instead of downloading it again..."
      mkdir -p "$CLONE/models"
      rm -f "$CLONE/models/$name.part"
      if cp "$file" "$CLONE/models/$name.part" && mv "$CLONE/models/$name.part" "$CLONE/models/$name"; then
        :
      else
        rm -f "$CLONE/models/$name.part"
        warn "Couldn't copy models/$name from $other, so npm run setup downloads it instead."
      fi
    done
  done <<EOF
$OTHER_CLONES
EOF
}

install_app() {
  cd "$CLONE" || die "Couldn't open $CLONE."
  info 'Installing packages (npm install)...'
  "$NPM" install --no-save --no-audit --no-fund || die 'npm install failed. The messages above say why.'
  info 'Getting Electron...'
  "$NODE" node_modules/electron/install.js || die 'Downloading Electron failed. The messages above say why.'
  copy_earlier_downloads
  info 'Getting the speech engine and models (npm run setup)...'
  "$NPM" run setup || die 'npm run setup failed. The messages above say why.'
  [ -f bin/whisper.json ] || die "npm run setup didn't set up whisper-server (bin/whisper.json missing)."
}

# ---------------------------------------------------------------- 7. launcher

add_launcher() {
  local app_dir=${TNT_SETUP_APP_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/applications}
  local bin_dir=${TNT_SETUP_BIN_DIR:-$HOME/.local/bin}
  "$NPM" run linux-app -- --dest "$app_dir" --bin-dir "$bin_dir" || die 'Creating the Linux launcher failed.'
  APP_PATH="$bin_dir/tnotetaker"
}

open_app() {
  if [ "$UNATTENDED" = 1 ]; then
    info "Unattended, so it doesn't open $APP."
    return
  fi
  if ask_yes "Open $APP now?" y; then
    nohup "$APP_PATH" >/dev/null 2>&1 &
    info "Opened $APP."
  fi
}

# ---------------------------------------------------------------- main

check_linux() {
  [ "$(uname -s)" = Linux ] || die 'This script is for Linux.'
  [ "$(id -u)" = 0 ] && die "Don't run this with sudo. Run it as your own user."
}

lock_holder_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -p "$1" -o comm= 2>/dev/null)" in
    *bash*) return 0 ;;
  esac
  return 1
}

take_lock() {
  local pid attempt
  mkdir -p "$STATE_DIR" || die "Couldn't create $STATE_DIR."
  for attempt in 1 2 3; do
    ln -s "$$" "$LOCK" 2>/dev/null && break
    pid=$(readlink "$LOCK" 2>/dev/null || true)
    [ "$pid" = "$$" ] && break
    if lock_holder_running "$pid"; then
      die "Setup is already running in another terminal. Let that one finish first. (If none is running, delete $LOCK.)"
    fi
    if [ -n "$pid" ] && mkdir "$LOCK.clearing" 2>/dev/null; then
      [ "$(readlink "$LOCK" 2>/dev/null || true)" = "$pid" ] && rm -f "$LOCK"
      rmdir "$LOCK.clearing"
    fi
    [ "$attempt" = 3 ] && die "Setup is already running. (Delete $LOCK if stuck.)"
    sleep 1
  done
  trap release_lock EXIT
  trap 'exit 1' HUP INT TERM
}

release_lock() {
  [ "$(readlink "$LOCK" 2>/dev/null || true)" = "$$" ] && rm -f "$LOCK"
}

main() {
  check_linux
  take_lock

  printf '\n  %s%s Linux setup%s\n' "$GREEN" "$APP" "$RESET"

  step "Pick a folder for $APP"
  select_clone_folder
  save_last_clone
  info "$APP goes in $CLONE"

  step 'Base tools and Node.js'
  setup_base_tools
  setup_node

  step 'whisper.cpp (the speech engine)'
  setup_whisper

  step 'GitHub'
  connect_github

  if [ "$CONTRIBUTOR" = 1 ]; then
    step 'Get the code'
    get_code
    step 'Your branch'
    set_contributor_branch
  else
    step 'Get the latest version'
    get_code
    set_latest_version
    carry_on_with_newer_installer
  fi

  step 'Install the app (packages, Electron, speech models)'
  install_app

  step 'Desktop launcher'
  add_launcher
  open_app

  printf '\n%sAll set.%s\n\n' "$GREEN" "$RESET"
  info "$APP runs from $CLONE. Run it from your app menu, \`tnotetaker\`, or \`npm start\`."
  if [ -n "$BRANCH" ]; then info "Branch: $BRANCH"; fi
  if [ -n "$WARNINGS" ]; then
    printf '\n  %sCheck these:%s\n' "$YELLOW" "$RESET"
    printf '%s' "$WARNINGS" | while IFS= read -r line; do [ -n "$line" ] && printf '  %s  - %s%s\n' "$YELLOW" "$line" "$RESET"; done
  fi
}

main "$@"
