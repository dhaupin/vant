#!/bin/bash
# VANT Stegoframe Poller Example - poll a Stegoframe room for messages
#
# Copy this file and remove .example to use it.
# Edit STEGOFRAME_URL, STEGOFRAME_ROOM, and STEGOFRAME_PASSPHRASE below.
# poll() is a template: out of the box it prints one line per interval.
#
# Usage: ./poll.example.sh [--interval SECONDS]
#   --interval SECONDS  Poll interval (default 30)

set -e

usage() {
  echo "Usage: ./poll.example.sh [--interval SECONDS]"
  echo "  --interval SECONDS  Poll interval (default 30)"
}

INTERVAL=30
while [ "$#" -gt 0 ]; do
  case "$1" in
    --interval)
      if [ -z "${2:-}" ]; then
        echo "Error: --interval needs a positive whole number of seconds." >&2
        usage >&2
        exit 2
      fi
      INTERVAL="$2"
      shift 2
      ;;
    --interval=*)
      INTERVAL="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! [[ "$INTERVAL" =~ ^[0-9]+$ ]] || [ "$INTERVAL" -le 0 ]; then
  echo "Error: interval must be a positive whole number of seconds (got: $INTERVAL)." >&2
  exit 2
fi

# EDIT THESE VALUES FOR YOUR SETUP
STEGOFRAME_URL="https://stegoframe.creadev.org"
STEGOFRAME_ROOM="your-room-name"
STEGOFRAME_PASSPHRASE="your-passphrase"

echo "=== VANT Stegoframe Poller ==="
echo "Room: $STEGOFRAME_ROOM"
echo "Interval: ${INTERVAL}s"
echo ""

# Poll function
poll() {
    # Replace this sample with your Stegoframe fetch, for example:
    #   curl -sS "$STEGOFRAME_URL/api/room/$STEGOFRAME_ROOM/messages" \
    #     -H "X-Passphrase: $STEGOFRAME_PASSPHRASE"
    #
    # Decode a recovered image with:
    #   vant stego recover --input=image.png --decrypt=YOUR_PASS
    echo "[$(date)] Polling..."
}

# Main loop
echo "Press Ctrl+C to stop"
while true; do
    poll
    sleep "$INTERVAL"
done
