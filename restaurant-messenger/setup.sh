#!/usr/bin/env bash
# One-step install for Restaurant Messenger.
#
#   On a fresh Linux server (Ubuntu/Debian):  sudo ./setup.sh
#   Re-run any time to update to the latest code; your .env and data are kept.
#
# It asks a few questions, installs Docker if needed, creates .env with strong passwords,
# starts the app (with HTTPS if you give it a domain), and prints everything you need to paste
# into Twilio, SendGrid and your POS/Zapier.
#
# Unattended: NONINTERACTIVE=1 RESTAURANT_NAME=... DOMAIN=... ./setup.sh  (any question can be given as a variable)
set -euo pipefail
cd "$(dirname "$0")"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die()  { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# ask VAR "Question" "default"  -> sets VAR (keeps an existing value from the environment)
ask() {
  local var="$1" q="$2" def="${3-}" cur="${!1-}"
  [ -n "$cur" ] && def="$cur"
  if [ "${NONINTERACTIVE:-0}" = "1" ]; then printf -v "$var" '%s' "$def"; return; fi
  local ans
  if [ -n "$def" ]; then read -r -p "  $q [$def]: " ans; else read -r -p "  $q: " ans; fi
  printf -v "$var" '%s' "${ans:-$def}"
}
ask_secret() {
  local var="$1" q="$2" cur="${!1-}"
  if [ "${NONINTERACTIVE:-0}" = "1" ] || [ -n "$cur" ]; then return; fi
  local ans; read -r -s -p "  $q (leave blank to skip): " ans; echo
  printf -v "$var" '%s' "$ans"
}
yesno() { # yesno "Question" default(y/n)
  local def="$2" ans
  if [ "${NONINTERACTIVE:-0}" = "1" ]; then [ "$def" = "y" ]; return; fi
  read -r -p "  $1 [$([ "$def" = y ] && echo Y/n || echo y/N)]: " ans
  ans="${ans:-$def}"; [[ "$ans" =~ ^[Yy] ]]
}
rand() { head -c 64 /dev/urandom | od -An -tx1 | tr -d ' \n' | head -c "$1"; }
sq() { printf "'%s'" "${1//\'/}"; }   # single-quoted value for .env (read literally by bash, Docker and Node)
json_field() { grep -o "\"$1\":[^,}]*" | head -1 | cut -d: -f2- | tr -d '"' | tr -d ' '; }

bold "Restaurant Messenger setup"
echo

# ---------- Docker ----------
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  bold "Docker is needed to run the app."
  if [ "$(uname -s)" = "Linux" ] && yesno "Install Docker now (official get.docker.com script)?" y; then
    [ "$(id -u)" = "0" ] || die "Run with sudo to install Docker:  sudo ./setup.sh"
    curl -fsSL https://get.docker.com | sh
  else
    die "Install Docker Desktop (Mac/Windows) or Docker Engine (Linux), then run this again."
  fi
fi
docker info >/dev/null 2>&1 || die "Docker is installed but not running (or you need sudo). Start it and run this again."

# ---------- Settings ----------
if [ -f .env ] && ! yesno "Found an existing .env. Keep it and just update/restart the app?" y; then
  cp .env ".env.backup.$(date +%s)"; rm .env; note "Old .env saved as a backup."
fi

if [ ! -f .env ]; then
  bold "About your restaurant"
  ask RESTAURANT_NAME "Restaurant name (shown in messages)" "Our Cafe"
  ask BUSINESS_ADDRESS "Mailing address (required at the bottom of marketing emails)" ""
  ask CITY "City, for weather (e.g. Chicago)" ""
  if [ -n "$CITY" ] && [ -z "${LATITUDE-}" ]; then
    geo=$(curl -fsS "https://geocoding-api.open-meteo.com/v1/search?count=1&name=$(printf %s "$CITY" | sed 's/ /%20/g')" || true)
    LATITUDE=$(printf %s "$geo" | json_field latitude); LONGITUDE=$(printf %s "$geo" | json_field longitude)
    GEO_TZ=$(printf %s "$geo" | json_field timezone)
    [ -n "$LATITUDE" ] && note "Found $CITY at $LATITUDE, $LONGITUDE ($GEO_TZ). For exact weather you can enter the restaurant's own coordinates instead."
  fi
  ask LATITUDE "Latitude (right-click the restaurant in Google Maps)" "${LATITUDE-}"
  ask LONGITUDE "Longitude" "${LONGITUDE-}"
  local_tz=$(cat /etc/timezone 2>/dev/null || timedatectl show -p Timezone --value 2>/dev/null || true)
  ask TZ "Time zone" "${GEO_TZ:-${local_tz:-America/New_York}}"
  ask OPEN_HOUR "Opening hour (0-23)" "7"
  ask CLOSE_HOUR "Closing hour (1-24)" "19"
  ask SEND_WINDOW_START "Earliest time to send messages" "09:00"
  ask SEND_WINDOW_END "Latest time to send messages (check your state's rules)" "20:00"
  echo
  bold "Web address"
  note "With a domain (e.g. messages.yourcafe.com) pointing to this server, you get HTTPS automatically."
  note "Leave blank to try it out locally first (no texting/email webhooks will work)."
  ask DOMAIN "Domain" ""
  ask OWNER_EMAIL "Your email (weekly summary + alerts)" ""
  echo
  bold "Texting (Twilio) - optional now, add later in .env"
  ask TWILIO_ACCOUNT_SID "Twilio Account SID" ""
  ask_secret TWILIO_AUTH_TOKEN "Twilio Auth Token"
  ask TWILIO_FROM_NUMBER "Twilio phone number, e.g. +15551234567 (or blank if using a Messaging Service)" ""
  ask TWILIO_MESSAGING_SERVICE_SID "Twilio Messaging Service SID (optional)" ""
  bold "Email (SendGrid) - optional now"
  ask_secret SENDGRID_API_KEY "SendGrid API key"
  ask EMAIL_FROM "Send emails from (an address on your verified domain)" ""
  echo
  AUTOMATIONS_ENABLED=0
  if yesno "Start sending weather reminders automatically right away? (Recommended: say no, review the messages in the dashboard first, then turn on in Settings.)" n; then AUTOMATIONS_ENABLED=1; fi

  if [ -n "$DOMAIN" ]; then PUBLIC_URL="https://$DOMAIN"; PROFILES=https; APP_BIND=127.0.0.1:3000
  else PUBLIC_URL="http://localhost:3000"; PROFILES=; APP_BIND=3000; fi

  ADMIN_PASSWORD=$(rand 24); WEBHOOK_SECRET=$(rand 32); IMPORT_TOKEN=$(rand 32)
  umask 077
  cat > .env <<ENV
# Created by setup.sh on $(date). Keep this file private.
# Dashboard login: admin / ADMIN_PASSWORD
ADMIN_PASSWORD=$(sq "${ADMIN_PASSWORD-}")
TZ=$(sq "${TZ-}")
PUBLIC_URL=$(sq "${PUBLIC_URL-}")
DOMAIN=$(sq "${DOMAIN-}")
COMPOSE_PROFILES=$(sq "${PROFILES-}")
APP_BIND=$(sq "${APP_BIND-}")

# First-run settings (applied once; change them later in the dashboard)
RESTAURANT_NAME=$(sq "${RESTAURANT_NAME-}")
BUSINESS_ADDRESS=$(sq "${BUSINESS_ADDRESS-}")
LATITUDE=$(sq "${LATITUDE-}")
LONGITUDE=$(sq "${LONGITUDE-}")
OPEN_HOUR=$(sq "${OPEN_HOUR-}")
CLOSE_HOUR=$(sq "${CLOSE_HOUR-}")
SEND_WINDOW_START=$(sq "${SEND_WINDOW_START-}")
SEND_WINDOW_END=$(sq "${SEND_WINDOW_END-}")
AUTOMATIONS_ENABLED=$(sq "${AUTOMATIONS_ENABLED-}")

# Weekly summary and alerts go here
OWNER_EMAIL=$(sq "${OWNER_EMAIL-}")

# Texting (blank = dry run)
TWILIO_ACCOUNT_SID=$(sq "${TWILIO_ACCOUNT_SID-}")
TWILIO_AUTH_TOKEN=$(sq "${TWILIO_AUTH_TOKEN-}")
TWILIO_FROM_NUMBER=$(sq "${TWILIO_FROM_NUMBER-}")
TWILIO_MESSAGING_SERVICE_SID=$(sq "${TWILIO_MESSAGING_SERVICE_SID-}")

# Email (blank = dry run)
SENDGRID_API_KEY=$(sq "${SENDGRID_API_KEY-}")
EMAIL_FROM=$(sq "${EMAIL_FROM-}")
SENDGRID_WEBHOOK_PUBLIC_KEY=

# Secrets for automatic order imports
WEBHOOK_SECRET=$(sq "${WEBHOOK_SECRET-}")
IMPORT_TOKEN=$(sq "${IMPORT_TOKEN-}")
ENV
  umask 022
  note "Saved settings and new passwords to .env"
fi

# ---------- Start ----------
set -a; . ./.env; set +a
mkdir -p data/inbox
chown -R 1000:1000 data 2>/dev/null || true   # the app runs as user 1000 inside the container
echo
bold "Building and starting (first time takes a few minutes)..."
docker compose up -d --build --remove-orphans

printf '  Waiting for the app'
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:3000/health >/dev/null 2>&1; then ok=1; break; fi
  printf '.'; sleep 2
done
echo
[ "${ok:-0}" = "1" ] || { docker compose logs --tail 40 app; die "The app didn't start. The log above shows why."; }

URL="${PUBLIC_URL:-http://localhost:3000}"
echo
bold "Done - Restaurant Messenger is running."
cat <<INFO

  Dashboard:   $URL
  Login:       admin / $ADMIN_PASSWORD
               (also saved in .env - store it in your password manager)

  Automatic order import (send your POS's daily sales report here):
    POST $URL/api/upload?token=$IMPORT_TOKEN
    or copy CSV files into:  $(pwd)/data/inbox/

INFO
if [ -n "${DOMAIN-}" ]; then cat <<INFO
  Paste into Twilio (Phone number > Messaging > "A message comes in"):
    $URL/api/webhooks/twilio
  Paste into SendGrid (Settings > Mail Settings > Event Webhook):
    $URL/api/webhooks/sendgrid?token=$WEBHOOK_SECRET

  Make sure $DOMAIN points to this server's IP and ports 80/443 are open;
  the HTTPS certificate is issued automatically on first visit.
INFO
else cat <<INFO
  Running in local test mode (no domain). Twilio/SendGrid webhooks and links in
  emails need a public https address - re-run setup with a domain to go live.
INFO
fi
cat <<INFO

  Next: open the dashboard, import your customer list and one order export
  (so it learns your column names), review the reminder messages, then turn
  on automatic reminders in Settings.

  Update later:  git pull && ./setup.sh     Logs:  docker compose logs -f app
INFO
