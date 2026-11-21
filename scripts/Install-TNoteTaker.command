#!/bin/bash
# TNoteTaker installer for macOS.
#
# Installs the latest version of TNoteTaker: the code on GitHub's main branch. The app
# then follows main and updates itself (the Update available button), so this only has
# to run once per Mac. Running it again is safe: it brings the copy up to date, reuses
# what earlier runs downloaded, and picks up where a stopped run left off.
#
# To run it, open Terminal, type `bash ` (with a space), drag this file into the window
# and press Return. (A file that came by Discord, Drive or email can't be double-clicked:
# macOS drops its permission to run.)
#
# It:
#   1. asks where to put TNoteTaker, or offers a copy an earlier run set up
#   2. finds or installs Apple's command line tools (git) and Homebrew
#   3. finds or installs Node.js and whisper.cpp
#   4. signs in to GitHub (the code is private) and accepts the invite to the repo
#   5. clones the repo on main, or brings an existing copy up to date, then carries on
#      with that version's own copy of this file if it differs, so an old copy of the
#      installer still installs what main needs
#   6. installs the app: npm packages, Electron and the speech models
#   7. puts TNoteTaker in Applications (it runs the code in that folder) and opens it
#
# It uses what's already on the Mac first and installs only what's missing. Homebrew,
# if it isn't installed yet, asks for the Mac's password.
#
# For a test or a scripted install, set TNT_SETUP_FOLDER to the folder for the code,
# TNT_SETUP_APP_DIR to the folder for TNoteTaker.app, and TNT_SETUP_UNATTENDED=1. It
# then never waits for an answer, stops where it would have asked one, doesn't remember
# the folder for next time, and doesn't open the app. TNT_SETUP_NO_HANDOFF=1 runs this
# file to the end instead of main's copy (for testing changes to it).
#
# The Install TNoteTaker app (installer/mac, in TNoteTaker-Setup.dmg) runs this file with
# TNT_SETUP_GUI=1 and TNT_SETUP_FOLDER set to the folder picked in its window. Then
# questions go to that window instead of Terminal, Homebrew asks for the password
# through SUDO_ASKPASS, the app isn't opened (the window's last page does that), and
# lines that start with "::tnt " tell the window what's happening (see tell). An old
# installer app hands over to main's copy of this file, so keep those lines working the
# same way.

# Run with bash, even when started as `sh file` (bash in its POSIX mode) or `zsh file`.
case "${BASH:-}" in
  */bash) ;;
  *) exec /bin/bash "$0" "$@" ;;
esac
# A Terminal opened with Rosetta would install Intel builds, which run slowly on Apple silicon.
if [ "$(/usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
  exec /usr/bin/arch -arm64 /bin/bash "$0" "$@"
fi

set -u -o pipefail

REPO='daojohnny39/TNoteTaker'
REPO_URL="https://github.com/$REPO.git"
OWNER='Johnny'
APP='TNoteTaker'
# Electron 45 needs Node.js 22.12 or later, and macOS 13 Ventura or later.
MIN_NODE='22.12.0'
MIN_MACOS=13
# Kept between runs: the folder the last run used.
STATE_DIR="$HOME/Library/Application Support/TNoteTaker-setup"
LAST_CLONE_FILE="$STATE_DIR/last-clone.txt"
# Names the folder a clone is going into until it's finished, so a clone that was stopped
# part-way can be told from someone's own copy that broke.
CLONING_FILE="$STATE_DIR/cloning.txt"
# A symlink whose target is the PID of the run that holds it.
LOCK="$STATE_DIR/install.lock"
# This file as it was when it started (if it's a plain file). Updating the clone it sits
# in can replace it on disk, so the check for a newer installer compares with this.
SELF_SUM=''
[ -f "$0" ] && SELF_SUM=$(cksum <"$0")

STEP_COUNT=8
STEP=0
STEP_TITLE=''
WARNINGS=''
UNATTENDED=0
[ "${TNT_SETUP_UNATTENDED:-}" = 1 ] && UNATTENDED=1
GUI=0
[ "${TNT_SETUP_GUI:-}" = 1 ] && GUI=1

CLONE=''
OTHER_CLONES=''
BRANCH=''
BREW=''
GIT=''
GH=''
NODE=''
NPM=''
APP_PATH=''

export HOMEBREW_NO_ENV_HINTS=1
# git must never open a sign-in prompt or window of its own; this script signs in itself.
export GIT_TERMINAL_PROMPT=0
export GCM_INTERACTIVE=never

# ---------------------------------------------------------------- output and questions

if [ -t 1 ]; then
  CYAN=$'\033[36m' GREEN=$'\033[32m' YELLOW=$'\033[33m' RED=$'\033[31m' GREY=$'\033[90m' RESET=$'\033[0m'
else
  CYAN='' GREEN='' YELLOW='' RED='' GREY='' RESET=''
fi

# A line for the installer app's window, which reads this script's output: "::tnt ", a
# word for what happened, then its details, each after a tab. The window handles:
#   step <n> <count> <title>
#   warn <text>              for the list on the last page
#   fail <text>              why setup stopped
#   ask <question> <label>=<answer>...
#                            buttons for a question (the first is the default); the
#                            window writes the answer of the one clicked to this
#                            script's input
#   code <code>              the one-time code for signing in to GitHub
#   app <path>               where TNoteTaker.app is, for the Open button
#   running                  TNoteTaker is already open
#   done                     setup finished (the window counts nothing else as finished)
tell() {
  [ "$GUI" = 1 ] || return 0
  local line="::tnt $1" field
  shift
  for field in "$@"; do line="$line"$'\t'"$(printf '%s' "$field" | tr '\t\r\n' '   ')"; done
  # On a line of its own, even after a program's progress line that didn't end.
  printf '\n%s\n' "$line"
}

step() {
  STEP=$((STEP + 1))
  STEP_TITLE=$1
  printf '\n%s[%d/%d] %s%s\n' "$CYAN" "$STEP" "$STEP_COUNT" "$1" "$RESET"
  tell step "$STEP" "$STEP_COUNT" "$1"
}

info() { printf '  %s\n' "$1"; }

warn() {
  printf '  %s%s%s\n' "$YELLOW" "$1" "$RESET"
  WARNINGS="$WARNINGS$1"$'\n'
  tell warn "$1"
}

die() {
  tell fail "$1"
  printf '\n%sSetup stopped: %s%s\n' "$RED" "$1" "$RESET" >&2
  printf 'Fix that and run this file again. It picks up where it left off.\n' >&2
  [ -n "$STEP_TITLE" ] && printf '%s(For %s) In step %d: %s%s\n' "$GREY" "$OWNER" "$STEP" "$STEP_TITLE" "$RESET" >&2
  exit 1
}

# Reads a line from the keyboard into REPLY, even if this script came in through a pipe.
ask() {
  [ "$UNATTENDED" = 1 ] && die "Setup needs an answer, but it's running unattended: $1"
  [ "$GUI" = 1 ] && die "Setup needs an answer the installer's window can't ask: $1"
  printf '%s' "$1"
  IFS= read -r REPLY </dev/tty || die "Couldn't read an answer from the keyboard."
}

# choose QUESTION LABEL=ANSWER...: asks in the installer's window, with a button for each
# label (the first is the default), and puts the clicked one's answer in REPLY. The
# window's answers come in on file 3 (see main).
choose() {
  [ "$UNATTENDED" = 1 ] && die "Setup needs an answer, but it's running unattended: $1"
  tell ask "$@"
  IFS= read -r REPLY <&3 || die "The installer's window closed."
}

# ask_yes QUESTION DEFAULT [UNATTENDED_ANSWER]: succeeds for yes. DEFAULT (y or n) is
# what Return means. Unattended, it answers UNATTENDED_ANSWER, or stops if there's none.
ask_yes() {
  if [ "$UNATTENDED" = 1 ]; then
    [ -n "${3:-}" ] || die "Setup needs an answer, but it's running unattended: $1"
    [ "$3" = y ]
    return
  fi
  if [ "$GUI" = 1 ]; then
    if [ "$2" = y ]; then choose "$1" 'Yes=y' 'No=n'; else choose "$1" 'No=n' 'Yes=y'; fi
    [ "$REPLY" = y ]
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

# version_ge A B: succeeds if version A is B or later.
version_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 }
    exit 0
  }'
}

# An absolute path for what someone typed or dragged into Terminal: no quotes, no
# trailing spaces or slash, "~" expanded and dragged-in "\ " turned back into spaces.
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

# Free gigabytes on the drive that would hold $1 (which may not exist yet).
free_gb() {
  local dir=$1
  while [ ! -d "$dir" ]; do dir=$(dirname "$dir"); done
  df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }'
}

# The URL of the origin remote in $1/.git/config. Reads the file directly because git
# may not be installed yet.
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

# True if $1 is a git clone whose origin is the TNoteTaker repo.
is_our_clone() {
  local url
  url=$(origin_url "$1") && is_repo_url "$url"
}

# A folder the code can go in: missing, empty (Finder's .DS_Store aside), or already a
# clone of the repo.
usable_folder() {
  [ ! -e "$1" ] && return 0
  [ -d "$1" ] || return 1
  is_our_clone "$1" && return 0
  local entry
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    [ "$(basename "$entry")" = .DS_Store ] || return 1
  done
  return 0
}

# The clone an installed TNoteTaker.app runs, from the stub scripts/mac-app.mjs wrote.
app_clone() {
  sed -n 's/^const CLONE = "\(.*\)";$/\1/p' "$1/Contents/Resources/app/main.js" 2>/dev/null | head -n 1
}

# ---------------------------------------------------------------- 1. folder

# Copies of the code set up before: the clone this file sits in, the folder the last
# run used, and the folders the installed apps run. One per line.
find_existing_clones() {
  local script_dir
  {
    script_dir=$(cd "$(dirname "$0")" 2>/dev/null && pwd) && dirname "$script_dir"
    [ -f "$LAST_CLONE_FILE" ] && { cat "$LAST_CLONE_FILE"; echo; }
    app_clone "/Applications/$APP.app"
    app_clone "$HOME/Applications/$APP.app"
  } | while IFS= read -r dir; do
    [ -n "$dir" ] && is_our_clone "$dir" && printf '%s\n' "$dir"
  done | awk '!seen[$0]++'
}

# Asks before using a folder that would cause trouble. Succeeds if it's fine to use.
check_folder() {
  local free
  case "$1/" in
    "$HOME/Desktop/"* | "$HOME/Documents/"* | "$HOME/Library/Mobile Documents/"*)
      ask_yes "$1 may sync to iCloud, which would upload about 1-2 GB and can break git. Use it anyway?" n || return 1 ;;
  esac
  free=$(free_gb "$1")
  if [ -n "$free" ] && [ "$free" -lt 3 ]; then
    ask_yes "Only $free GB is free on that drive. Setup needs about 3 GB. Use it anyway?" n || return 1
  fi
  return 0
}

select_clone_folder() {
  local existing first picked
  existing=$(find_existing_clones)

  # The folder for the code itself (not the one to put it in), for the installer's window
  # and scripted installs. Used as given: no quotes or backslashes to undo, unlike a
  # folder dragged into Terminal.
  if [ -n "${TNT_SETUP_FOLDER:-}" ]; then
    CLONE=$TNT_SETUP_FOLDER
    case "$CLONE" in /*) ;; *) CLONE="$PWD/$CLONE" ;; esac
    while [ "${#CLONE}" -gt 1 ] && [ "${CLONE%/}" != "$CLONE" ]; do CLONE=${CLONE%/}; done
    usable_folder "$CLONE" || die "$CLONE (TNT_SETUP_FOLDER) already exists and isn't a copy of $APP."
    OTHER_CLONES=$(printf '%s\n' "$existing" | grep -vxF "$CLONE")
    return
  fi
  [ "$UNATTENDED" = 1 ] && die 'Set TNT_SETUP_FOLDER to the folder for the code when TNT_SETUP_UNATTENDED is on.'

  first=$(printf '%s\n' "$existing" | head -n 1)
  if [ -n "$first" ]; then
    info "Found a copy of $APP from before: $first"
    if ask_yes 'Use it? Setup brings it up to date and reuses what it already downloaded.' y; then
      CLONE=$first
      OTHER_CLONES=$(printf '%s\n' "$existing" | grep -vxF "$CLONE")
      return
    fi
  fi

  while true; do
    info "$APP goes in a folder named $APP. Press Return to put it in your home folder"
    info "($HOME/$APP), or drag a different folder here and press Return."
    ask '  Folder: '
    picked=$REPLY
    if [ -z "$(printf '%s' "$picked" | tr -d '[:space:]')" ]; then picked=$HOME; else picked=$(clean_path "$picked"); fi
    if [ -e "$picked" ] && [ ! -d "$picked" ]; then
      info "$picked isn't a folder."
      continue
    fi
    # Picking the TNoteTaker folder itself works too.
    if is_our_clone "$picked"; then CLONE=$picked; else CLONE="${picked%/}/$APP"; fi
    if ! usable_folder "$CLONE"; then
      info "$CLONE already exists and isn't a copy of $APP. Pick a different folder."
      continue
    fi
    check_folder "$CLONE" || continue
    OTHER_CLONES=$(printf '%s\n' "$existing" | grep -vxF "$CLONE")
    return
  done
}

save_last_clone() {
  # A scripted or test run isn't the copy to offer next time.
  [ "$UNATTENDED" = 1 ] && return
  mkdir -p "$STATE_DIR" && printf '%s' "$CLONE" >"$LAST_CLONE_FILE"
}

# ---------------------------------------------------------------- 2. command line tools and Homebrew

have_clt() {
  /usr/bin/xcode-select -p >/dev/null 2>&1 && /usr/bin/xcrun --find git >/dev/null 2>&1
}

apple_silicon() {
  [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]
}

# False for an Intel program on Apple silicon (left over from an Intel Mac), which runs
# slowly through Rosetta and would make npm install Intel builds.
native_program() {
  apple_silicon || return 0
  /usr/bin/file -bL "$1" 2>/dev/null | grep -q arm64
}

# Homebrew fully supports only Apple silicon with macOS 15 or later. Elsewhere it may
# build things from source, which can take hours, or fail. Says so once, before
# Homebrew installs anything.
BREW_WARNED=''
brew_install() {
  local version
  if [ -z "$BREW_WARNED" ]; then
    BREW_WARNED=yes
    version=$(sw_vers -productVersion)
    if ! apple_silicon || [ "${version%%.*}" -lt 15 ]; then
      warn "Homebrew fully supports only Macs with Apple silicon and macOS 15 or later (this one: macOS $version$(apple_silicon || printf ', Intel')). It may have to build $1 from source, which can take an hour or more, or fail."
    fi
  fi
  "$BREW" install "$@"
}

# Homebrew for this Mac's chip: /opt/homebrew on Apple silicon, /usr/local on Intel.
find_brew() {
  local brew
  if apple_silicon; then brew=/opt/homebrew/bin/brew; else brew=/usr/local/bin/brew; fi
  [ -x "$brew" ] && printf '%s' "$brew"
}

use_brew() {
  BREW=$1
  eval "$("$BREW" shellenv)"
}

install_homebrew() {
  local installer
  # Homebrew's installer stops on Intel Macs now.
  apple_silicon ||
    die "This Mac has an Intel chip, and Homebrew, which installs what $APP needs on a Mac, no longer installs on Intel Macs. Use $APP on a Mac with Apple silicon, or on a Windows PC."
  id -Gn | tr ' ' '\n' | grep -qx admin ||
    die "Installing Homebrew needs an administrator account on this Mac. Sign in as an administrator (or ask whoever set up this Mac to run this), then run it again."
  [ "$UNATTENDED" = 1 ] && die "Installing Homebrew needs the Mac's password, so it can't run unattended."
  info 'Installing Homebrew, which also installs Apple'\''s command line tools. It takes 5-15 minutes.'
  if [ "$GUI" = 1 ]; then
    info "It asks for this Mac's password in a window."
  else
    info "It asks for this Mac's password (nothing shows while you type; press Return at the end),"
    info 'and then to press Return once more.'
  fi
  installer=$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh) ||
    die "Couldn't download Homebrew's installer. Check the internet connection, then run this again."
  if [ "$GUI" = 1 ]; then
    # No Terminal to type the password in: sudo asks through the window's SUDO_ASKPASS.
    [ -n "${SUDO_ASKPASS:-}" ] || die "Installing Homebrew needs the Mac's password, and the installer's window can't ask for it."
    NONINTERACTIVE=1 /bin/bash -c "$installer" </dev/null || die "Homebrew's installer stopped. The details say why."
  else
    /bin/bash -c "$installer" </dev/tty || die "Homebrew's installer stopped. The messages above say why."
  fi
  BREW=$(find_brew) || die "Homebrew installed, but brew isn't where it should be."
  use_brew "$BREW"
  # Homebrew's own next step, so Terminal finds brew (and the Node.js it installs) later too.
  if apple_silicon && ! grep -qs 'brew shellenv' "$HOME/.zprofile"; then
    # shellcheck disable=SC2016 # written as is, for zsh to run
    printf '\neval "$(%s shellenv)"\n' "$BREW" >>"$HOME/.zprofile"
    info 'Added Homebrew to ~/.zprofile, so Terminal finds it.'
  fi
  info "Installed $("$BREW" --version | head -n 1)."
}

# Installs Homebrew the first time something needs it.
require_brew() {
  [ -n "$BREW" ] && return
  install_homebrew
}

install_clt() {
  local waited=0
  [ "$UNATTENDED" = 1 ] && die "Apple's command line tools are missing, and installing them needs a click, so it can't run unattended."
  info "Installing Apple's command line tools (they include git). Click Install in the window that"
  info 'opens and agree to the license. This waits until they are installed.'
  /usr/bin/xcode-select --install >/dev/null 2>&1
  until have_clt; do
    sleep 10
    waited=$((waited + 10))
    [ "$waited" -ge 3600 ] && die "Apple's command line tools still aren't installed after an hour."
    if [ $((waited % 60)) = 0 ]; then
      info "Still waiting for Apple's command line tools. If you closed that window, run this in another Terminal window: xcode-select --install"
    fi
  done
  info "Installed Apple's command line tools."
}

find_whisper_server() {
  local server
  server=$(command -v whisper-server 2>/dev/null) && native_program "$server" && printf '%s' "$server"
}

# A node new enough for Electron, with npm next to it. On Apple silicon it must be an
# Apple silicon build (asked from node itself: version managers put a script in front).
node_ok() {
  local version
  [ -n "$1" ] && [ -x "$1" ] && [ -x "$(dirname "$1")/npm" ] || return 1
  version=$("$1" --version 2>/dev/null | sed -n 's/^v\([0-9][0-9.]*\).*/\1/p')
  [ -n "$version" ] && version_ge "$version" "$MIN_NODE" || return 1
  apple_silicon || return 0
  [ "$("$1" -p process.arch 2>/dev/null)" = arm64 ]
}

# The first new-enough Node.js: the one Terminal finds, then the usual install folders.
find_node() {
  local candidate prefix=${HOMEBREW_PREFIX:-}
  for candidate in "$(command -v node 2>/dev/null)" ${prefix:+"$prefix/bin/node"} \
    /opt/homebrew/bin/node /usr/local/bin/node ${prefix:+"$prefix/opt/node/bin/node"}; do
    if node_ok "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

setup_tools() {
  BREW=$(find_brew)
  [ -n "$BREW" ] && use_brew "$BREW"
  local need=''
  # Homebrew's installer brings Apple's command line tools along. On Intel Macs, where
  # Homebrew no longer installs, they're installed on their own below.
  have_clt || ! apple_silicon || need='yes'
  find_node >/dev/null || need='yes'
  find_whisper_server >/dev/null || need='yes'

  if [ -n "$BREW" ]; then
    info "Found $("$BREW" --version | head -n 1) at $BREW."
  elif [ -n "$need" ]; then
    install_homebrew
  else
    info "Homebrew isn't needed: everything it would install is already here."
  fi

  if have_clt; then
    info "Found Apple's command line tools at $(/usr/bin/xcode-select -p)."
  else
    install_clt
  fi
  GIT=$(command -v git 2>/dev/null) || GIT=/usr/bin/git
  info "Using $("$GIT" --version) at $GIT."
}

# ---------------------------------------------------------------- 3. Node.js and whisper.cpp

setup_node() {
  local prefix
  NODE=$(find_node)
  if [ -n "$NODE" ]; then
    info "Using Node.js $("$NODE" --version) at $NODE."
  else
    local old
    old=$(command -v node 2>/dev/null)
    [ -n "$old" ] && info "Node.js $("$old" --version 2>/dev/null) at $old is older than $MIN_NODE."
    require_brew
    if "$BREW" list --formula node >/dev/null 2>&1; then
      info 'Upgrading the Node.js Homebrew installed...'
      "$BREW" upgrade node
    else
      info 'Installing Node.js with Homebrew...'
      brew_install node
    fi
    # Homebrew may not link it over another Node.js, but its own folder always has it.
    prefix=$("$BREW" --prefix)
    NODE="$prefix/opt/node/bin/node"
    node_ok "$NODE" || die "Installing Node.js with Homebrew didn't work. The messages above say why."
    info "Installed Node.js $("$NODE" --version)."
  fi
  NPM="$(dirname "$NODE")/npm"
  # npm scripts, and the app (which keeps this PATH), use whichever node comes first.
  PATH="$(dirname "$NODE"):$PATH"
  export PATH
}

setup_whisper() {
  local server
  server=$(find_whisper_server)
  if [ -n "$server" ]; then
    info "Found whisper-server at $server."
  else
    require_brew
    info 'Installing whisper.cpp with Homebrew...'
    brew_install whisper-cpp || die "Installing whisper.cpp with Homebrew didn't work. The messages above say why."
    server=$(find_whisper_server) || die "whisper.cpp installed, but whisper-server isn't on PATH."
    info "Installed whisper-server at $server."
  fi
  apple_silicon ||
    warn "This Mac has an Intel chip, so Whisper runs slowly here and the text falls behind a live lecture. Settings > Speech engine can run it on a faster computer of yours."
}

# ---------------------------------------------------------------- 4. GitHub

git_can_read() {
  "$GIT" ls-remote --heads "$REPO_URL" main >/dev/null 2>&1
}

require_gh() {
  [ -n "$GH" ] && return
  GH=$(command -v gh 2>/dev/null)
  if [ -z "$GH" ]; then
    require_brew
    info 'Installing GitHub CLI (gh) with Homebrew, to sign in to GitHub...'
    brew_install gh || die "Installing GitHub CLI didn't work. The messages above say why."
    GH=$(command -v gh 2>/dev/null) || die "GitHub CLI installed, but gh isn't on PATH."
  fi
}

gh_sign_in() {
  [ "$UNATTENDED" = 1 ] && die "Signing in to GitHub needs a browser, so it can't run unattended."
  if [ "$GUI" = 1 ]; then
    info 'Sign in to GitHub in your browser with the one-time code the window shows. Create a free account there if you need one.'
    # Without a terminal, gh prints the code and the page for it, then waits for the
    # sign-in. The window shows the code and opens the page.
    "$GH" auth login --hostname github.com --git-protocol https --web 2>&1 </dev/null | while IFS= read -r line; do
      printf '%s\n' "$line"
      case "$line" in
        *'one-time code: '*) tell code "${line##*one-time code: }" ;;
      esac
    done || die "GitHub sign-in didn't finish. Run this again to retry."
    return
  fi
  info 'Sign in to GitHub in your browser. Create a free account there if you need one.'
  info 'GitHub CLI shows a one-time code: press Return, then enter the code on the page that opens.'
  info 'If it asks whether to authenticate Git with your GitHub credentials, press Return (yes).'
  local clipboard=''
  # Older GitHub CLI versions can't copy the code.
  "$GH" auth login --help 2>&1 | grep -q -- '--clipboard' && clipboard='--clipboard'
  "$GH" auth login --hostname github.com --git-protocol https --web ${clipboard:+"$clipboard"} </dev/tty ||
    die "GitHub sign-in didn't finish. Run this again to retry."
}

# Signs in to GitHub (unless git can already get the code) and waits until that account
# can read the repo, accepting the invite to it on the way.
connect_github() {
  local login invite
  if git_can_read; then
    info "Git can already get $APP from GitHub."
    return
  fi
  # A copy from before may reach GitHub another way, such as SSH keys.
  if is_our_clone "$CLONE" && origin_works; then
    info "The copy at $CLONE can already get $APP from GitHub."
    return
  fi
  require_gh
  while true; do
    "$GH" auth status --hostname github.com >/dev/null 2>&1 || gh_sign_in
    login=$("$GH" api user --jq .login 2>/dev/null) || die "Couldn't reach GitHub as the signed-in account."
    info "Signed in to GitHub as $login."
    # Lets git (and the app's updates) use this sign-in.
    "$GH" auth setup-git --hostname github.com || die "Couldn't set git up to use the GitHub sign-in."

    if "$GH" api "repos/$REPO" --silent >/dev/null 2>&1; then
      info "$login has access to $REPO."
      break
    fi
    invite=$("$GH" api user/repository_invitations --jq ".[] | select(.repository.full_name == \"$REPO\") | .id" 2>/dev/null | head -n 1)
    if [ -n "$invite" ]; then
      info "Accepting the invite to $REPO..."
      "$GH" api -X PATCH "user/repository_invitations/$invite" --silent >/dev/null 2>&1 && continue
      warn "Couldn't accept the invite automatically. Accept it in the browser page that just opened."
      open "https://github.com/$REPO/invitations"
    fi

    printf '\n  %sThe GitHub account %s doesn'\''t have access to %s yet.%s\n' "$YELLOW" "$login" "$REPO" "$RESET"
    printf '  %s%s: add %s as a collaborator at https://github.com/%s/settings/access%s\n' "$YELLOW" "$OWNER" "$login" "$REPO" "$RESET"
    printf '  Then setup accepts the invite for you.\n'
    if [ "$GUI" = 1 ]; then
      choose "The GitHub account $login doesn't have access to $APP yet. $OWNER: add $login as a collaborator at https://github.com/$REPO/settings/access. Then click Check Again, and setup accepts the invite for you." \
        'Check Again=' 'Use a Different Account=d' 'Stop=q'
    else
      ask '  Press Return to check again, type d to use a different GitHub account, or q to stop: '
    fi
    case "$REPLY" in
      [Qq]*) die 'Setup stopped before getting the code. Run it again once you have access.' ;;
      [Dd]*)
        info 'First sign out of github.com in the browser page that opens, or GitHub picks the same account again.'
        open 'https://github.com/logout'
        gh_sign_in ;;
    esac
  done
  git_can_read || die "Signed in to GitHub, but git still can't get $REPO. Run this again."
}

# ---------------------------------------------------------------- 5. code

# True if the copy's origin answers without a prompt. Over SSH that's the ssh git would
# use (one with your agent, say), told never to ask anything.
origin_works() {
  local ssh=${GIT_SSH_COMMAND:-}
  [ -n "$ssh" ] || ssh=$("$GIT" -C "$CLONE" config core.sshCommand 2>/dev/null)
  GIT_SSH_COMMAND="${ssh:-ssh} -o BatchMode=yes -o ConnectTimeout=10" \
    "$GIT" -C "$CLONE" ls-remote --heads origin >/dev/null 2>&1
}

# An existing clone must fetch without a prompt, since the app checks for updates in
# the background. A clone over SSH that can't do that is switched to HTTPS.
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
    # A clone made with --single-branch of another branch doesn't fetch main by itself.
    "$GIT" -C "$CLONE" fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main' ||
      die 'git fetch failed. The messages above say why.'
    # A clone that was stopped part-way has no commit checked out yet, or only some of its
    # files and no index. Finish it from main, but only one this setup was cloning: anyone
    # else's copy may hold their own work.
    if ! "$GIT" -C "$CLONE" rev-parse --verify --quiet HEAD >/dev/null || [ ! -f "$CLONE/.git/index" ]; then
      [ "$(cat "$CLONING_FILE" 2>/dev/null)" = "$CLONE" ] ||
        die "git can't tell which files the copy at $CLONE has (no commit is checked out, or its index is missing). Setup didn't leave it like that, so it won't touch it: it may hold work of your own. If nothing in that folder is yours, delete the folder and run this again. Otherwise fix it with git, or move it somewhere else."
      info 'This copy was stopped part-way through its download. Finishing it...'
      # Left by the git that was stopped. Nothing else works in a copy without an index.
      rm -f "$CLONE/.git/index.lock"
      "$GIT" -C "$CLONE" checkout --force -B main origin/main || die "Couldn't finish the copy. The messages above say why."
    fi
  else
    mkdir -p "$(dirname "$CLONE")" || die "Couldn't create $(dirname "$CLONE")."
    # git clone wants an empty folder; Finder may have left a .DS_Store in it.
    rm -f "$CLONE/.DS_Store"
    mkdir -p "$STATE_DIR" && printf '%s' "$CLONE" >"$CLONING_FILE"
    "$GIT" clone --branch main "$REPO_URL" "$CLONE" || die 'git clone failed. The messages above say why.'
  fi
  rm -f "$CLONING_FILE"
}

# The copy follows main, the latest version: the app updates from whichever branch its
# clone has checked out. Puts it on main (asking first if it follows another branch) and
# brings it up to date.
set_latest_version() {
  local current where counts behind ahead
  current=$("$GIT" -C "$CLONE" branch --show-current)
  if [ "$current" != main ]; then
    if [ -n "$current" ]; then where="the $current branch"; else where='a detached commit'; fi
    if uncommitted; then
      warn "The copy at $CLONE is on $where and has uncommitted changes, so it stays there. Commit or stash them, then run this again to switch it to main."
      BRANCH=$current
      return
    fi
    if ! ask_yes "The copy at $CLONE follows $where, not main (the latest version). Switch it to main? Commits on $where stay in the copy." n n; then
      info "Kept it on $where."
      BRANCH=$current
      return
    fi
    # Never overwrite the speech models (ignored files only on this Mac).
    if "$GIT" -C "$CLONE" rev-parse --verify --quiet refs/heads/main >/dev/null; then
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore main
    else
      "$GIT" -C "$CLONE" checkout --no-overwrite-ignore --no-track -b main origin/main
    fi || die "Couldn't switch the copy to main. The messages above say why."
    info 'Switched it to main.'
  fi

  # Track main explicitly, like the app's updater: git refuses to for a clone that only
  # fetches another branch (git clone --single-branch).
  { "$GIT" -C "$CLONE" config branch.main.remote origin && "$GIT" -C "$CLONE" config branch.main.merge refs/heads/main; } ||
    die "Couldn't set main to follow GitHub."
  counts=$("$GIT" -C "$CLONE" rev-list --left-right --count origin/main...HEAD) || die "Couldn't compare main with GitHub's copy."
  behind=$(printf '%s' "$counts" | awk '{ print $1 }')
  ahead=$(printf '%s' "$counts" | awk '{ print $2 }')
  if [ "$ahead" != 0 ]; then
    warn "This copy's main has $ahead commit(s) that aren't on GitHub, so the app can't update it. Ask $OWNER what to do with them."
  elif [ "$behind" != 0 ] && uncommitted; then
    warn "GitHub has $behind newer commit(s), but this copy has uncommitted changes, so it stays on the version it has. Undo them (git checkout -- .), then run this again."
  elif [ "$behind" != 0 ]; then
    "$GIT" -C "$CLONE" merge --ff-only --no-overwrite-ignore --quiet origin/main || die "Couldn't update the copy. The messages above say why."
    info "Updated it to the latest version ($behind new commit(s))."
  else
    info 'It has the latest version.'
  fi
  BRANCH=main
}

# The code just fetched has its own copy of this installer, which knows what that code
# needs (a newer Node.js, say). If it differs from this file, carry on with that one, on
# the same folder. TNT_SETUP_NO_HANDOFF=1 keeps this file.
carry_on_with_newer_installer() {
  local installer="$CLONE/scripts/Install-TNoteTaker.command"
  [ "${TNT_SETUP_NO_HANDOFF:-}" = 1 ] && return
  [ "$BRANCH" = main ] && [ -f "$installer" ] || return
  # Only a copy that really is at GitHub's main: one that couldn't be updated may have an
  # older installer than this file.
  [ "$("$GIT" -C "$CLONE" rev-parse HEAD)" = "$("$GIT" -C "$CLONE" rev-parse origin/main)" ] || return
  [ -n "$SELF_SUM" ] && [ "$(cksum <"$installer")" = "$SELF_SUM" ] && return
  info 'The latest version comes with a different version of this installer. Carrying on with that one...'
  export TNT_SETUP_FOLDER="$CLONE" TNT_SETUP_NO_HANDOFF=1
  # Same process, so the lock stays this run's. It takes over the window's answers too.
  [ "$GUI" = 1 ] && exec /bin/bash "$installer" <&3 3<&-
  exec /bin/bash "$installer"
}

# ---------------------------------------------------------------- 6. app

# If another copy of the code on this Mac already downloaded the speech models, copy
# them instead of downloading them again. npm run setup skips what's already there.
copy_earlier_downloads() {
  local other file name
  # Copies and downloads cut short by an earlier run; nothing picks them up again.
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
      # Under another name first: npm run setup skips files that exist, so a copy cut
      # short must not end up with the real name. -c makes an APFS clone (instant, and
      # no extra space).
      rm -f "$CLONE/models/$name.part"
      if { cp -c "$file" "$CLONE/models/$name.part" 2>/dev/null || cp "$file" "$CLONE/models/$name.part"; } &&
        mv "$CLONE/models/$name.part" "$CLONE/models/$name"; then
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
  # --no-save, like the app's updater, so npm never rewrites package-lock.json.
  "$NPM" install --no-save --no-audit --no-fund || die 'npm install failed. The messages above say why.'
  # Electron downloads its program on first use, not during npm install.
  info 'Getting Electron...'
  "$NODE" node_modules/electron/install.js || die "Downloading Electron failed. The messages above say why."
  copy_earlier_downloads
  info 'Getting the speech models (npm run setup). It skips what is already there.'
  "$NPM" run setup || die 'npm run setup failed. The messages above say why.'
  [ -f bin/whisper.json ] || die "npm run setup didn't find whisper-server."
}

# ---------------------------------------------------------------- 7. Applications

# Any TNoteTaker.app that's open, wherever it is.
app_running() {
  pgrep -f "/$APP.app/Contents/MacOS/" >/dev/null 2>&1
}

add_app() {
  local dir=${TNT_SETUP_APP_DIR:-}
  if [ -z "$dir" ]; then
    if [ -w /Applications ]; then dir=/Applications; else dir="$HOME/Applications"; fi
  fi
  # Builds TNoteTaker.app around this clone, and keeps this PATH for it (git, npm and
  # whisper-server are found from the Dock too).
  "$NPM" run mac-app -- --dest "$dir" || die 'Adding TNoteTaker to Applications failed. The messages above say why.'
  APP_PATH="$dir/$APP.app"
}

open_app() {
  if [ "$GUI" = 1 ]; then
    # The window's last page has the Open button.
    tell app "$APP_PATH"
    app_running && tell running
  elif [ "$UNATTENDED" = 1 ]; then
    info "Unattended, so it doesn't open $APP."
  elif app_running; then
    # Opening it now would only bring the open one to the front.
    info "$APP is already open. Quit it (Cmd+Q) and open it again to use this copy."
  else
    open "$APP_PATH" && info "Opened $APP."
  fi
}

# ---------------------------------------------------------------- main

check_mac() {
  local version
  [ "$(uname -s)" = Darwin ] || die 'This installer is for macOS. On Windows, use Install-TNoteTaker.cmd.'
  [ "$(id -u)" = 0 ] && die "Don't run this with sudo. Run it as yourself; it asks for the password if it needs it."
  version=$(sw_vers -productVersion)
  [ "${version%%.*}" -ge "$MIN_MACOS" ] 2>/dev/null ||
    die "$APP needs macOS 13 Ventura or later, and this Mac has macOS $version. Update it in System Settings > General > Software Update."
}

# Two runs at once would install into the same folders. Making a symlink either works
# or fails in one step, and its target says which run holds the lock.
take_lock() {
  local pid attempt
  mkdir -p "$STATE_DIR" || die "Couldn't create $STATE_DIR."
  for attempt in 1 2 3; do
    ln -s "$$" "$LOCK" 2>/dev/null && break
    pid=$(readlink "$LOCK" 2>/dev/null)
    # Already this run's: an earlier installer handed over to this one (same process).
    [ "$pid" = "$$" ] && break
    if lock_holder_running "$pid"; then
      die "Setup is already running in another window. Let that one finish first. (If none is open, delete $LOCK and run this again.)"
    fi
    # Left behind by a run that stopped without cleaning up. Only one run at a time may
    # clear it (mkdir also works or fails in one step), and only if it still names the
    # same dead run, so two new runs can't both take it over. Taking it is the ln above.
    if [ -n "$pid" ] && mkdir "$LOCK.clearing" 2>/dev/null; then
      [ "$(readlink "$LOCK" 2>/dev/null)" = "$pid" ] && rm -f "$LOCK"
      rmdir "$LOCK.clearing"
    fi
    [ "$attempt" = 3 ] &&
      die "Setup is already running in another window. Let that one finish first. (If none is open, delete $LOCK and run this again.)"
    sleep 1
  done
  trap release_lock EXIT
  # Closing the window or Ctrl+C still runs the EXIT trap.
  trap 'exit 1' HUP INT TERM
}

# True if PID $1 is still a running installer. After a restart the number may belong to
# something else by now, so it has to be bash too (ucomm is the program's own name,
# whatever it was started as).
lock_holder_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -p "$1" -o ucomm= 2>/dev/null)" in
    *bash*) return 0 ;;
  esac
  return 1
}

release_lock() {
  [ "$(readlink "$LOCK" 2>/dev/null)" = "$$" ] && rm -f "$LOCK"
}

banner() {
  printf '\n  %s%s installer%s\n\n' "$GREEN" "$APP" "$RESET"
  info "This installs the latest version of $APP. It uses what is already installed and"
  info 'downloads the rest (up to 1-2 GB), which can take 10-30 minutes. You will be asked to:'
  info "  - pick a folder for $APP"
  info "  - sign in to GitHub ($APP's code is private: $OWNER adds you first)"
  info "  - maybe type this Mac's password, if Homebrew isn't installed yet"
  info 'Everything else runs on its own.'
}

summary() {
  printf '\n%sAll set.%s\n\n' "$GREEN" "$RESET"
  info "$APP runs from $CLONE. Don't move or delete that folder."
  if [ "$BRANCH" = main ]; then
    info 'It follows main, the latest version.'
  elif [ -n "$BRANCH" ]; then
    info "It follows the $BRANCH branch, not main."
  fi
  info "Open $APP from $APP_PATH, Launchpad or Spotlight."
  echo
  info 'It keeps itself up to date: when "Update available" shows in the top-right corner,'
  info 'click it, then confirm.'
  echo
  info 'The first time you press Record, macOS asks to let it use the microphone. Click Allow.'
  if [ -n "$WARNINGS" ]; then
    printf '\n  %sCheck these:%s\n' "$YELLOW" "$RESET"
    printf '%s' "$WARNINGS" | while IFS= read -r line; do printf '  %s  - %s%s\n' "$YELLOW" "$line" "$RESET"; done
  fi
}

main() {
  # The window's answers come in on file 3 (see choose). Everything else gets no input, so
  # a program waiting for some fails instead of taking an answer meant for a question.
  [ "$GUI" = 1 ] && exec 3<&0 </dev/null
  check_mac
  take_lock
  banner

  step "Pick a folder for $APP"
  select_clone_folder
  save_last_clone
  info "$APP goes in $CLONE"

  step "Apple's command line tools and Homebrew"
  setup_tools

  step 'Node.js'
  setup_node

  step 'whisper.cpp (the speech engine)'
  setup_whisper

  step 'GitHub'
  connect_github

  step 'Get the latest version'
  get_code
  set_latest_version
  carry_on_with_newer_installer

  step 'Install the app (packages, Electron, speech models)'
  install_app

  step 'Applications and first launch'
  add_app
  open_app

  summary
  tell "done"
}

main "$@"
