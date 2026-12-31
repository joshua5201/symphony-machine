#!/bin/sh
set -eu

case "${0##*/}" in
  tmux)
    exec "$UPGRADE_TEST_TMUX" -L "$UPGRADE_TEST_SOCKET" -f /dev/null "$@"
    ;;
  ssh)
    host=
    batch=
    no_tty=
    for arg do
      if [ "$arg" = fixture-worker ]; then host=$arg; fi
      if [ "$arg" = BatchMode=yes ]; then batch=$arg; fi
      if [ "$arg" = -T ]; then no_tty=$arg; fi
      command=$arg
    done
    [ -n "$host" ] && [ -n "$batch" ] && [ -n "$no_tty" ] || exit 255
    [ ! -e "$UPGRADE_TEST_ROOT/offline" ] || exit 255
    exec /bin/sh -c "$command"
    ;;
  gh)
    [ "$1" = api ] || exit 1
    case "$4" in
      repos/owner/repo/commits/main)
        git --git-dir="$UPGRADE_TEST_ROOT/remote.git" rev-parse refs/heads/main
        ;;
      repos/owner/repo/commits/*/pulls)
        cat "$UPGRADE_TEST_ROOT/verified"
        ;;
      *) exit 1 ;;
    esac
    ;;
  codex|codex.js)
    [ "$1" = --version ] || exit 1
    [ ! -e "$UPGRADE_TEST_ROOT/codex-broken" ] || exit 1
    printf 'codex-cli %s\n' "$(cat "$UPGRADE_TEST_ROOT/codex-version")"
    ;;
  npm)
    if [ "$1" = root ] && [ "$2" = --global ]; then
      printf '%s\n' "$UPGRADE_TEST_ROOT/npm"
    elif [ "$1" = install ] && [ "$2" = --global ] && [ "$3" = @openai/codex@latest ]; then
      printf '%s\n' 'codex updater' >> "$UPGRADE_TEST_ROOT/events"
      [ ! -e "$UPGRADE_TEST_ROOT/codex-update-fails" ] || exit 1
      printf '%s\n' 2.0.0 > "$UPGRADE_TEST_ROOT/codex-version"
    else
      exit 1
    fi
    ;;
  agy)
    if [ "$1" = --version ]; then
      [ ! -e "$UPGRADE_TEST_ROOT/agy-broken" ] || exit 1
      cat "$UPGRADE_TEST_ROOT/agy-version"
    elif [ "$1" = update ] && [ "${2:-}" = --help ]; then
      printf '%s\n' 'Usage: agy update [flags]' >&2
    elif [ "$1" = update ]; then
      printf '%s\n' 'agy updater' >> "$UPGRADE_TEST_ROOT/events"
      if [ -e "$UPGRADE_TEST_ROOT/agy-update-breaks" ]; then
        touch "$UPGRADE_TEST_ROOT/agy-broken"
        exit 1
      fi
      printf '%s\n' 2.0.0 > "$UPGRADE_TEST_ROOT/agy-version"
    else
      exit 1
    fi
    ;;
  *) exit 1 ;;
esac
