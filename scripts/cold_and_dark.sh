#!/usr/bin/env bash
# Cold and Dark - takes the Qadhely backend from cold and dark to ready for taxi. (macOS)
# The Windows version is cold_and_dark.ps1; both do the same steps.
#
#   scripts/cold_and_dark.sh                 backend + tunnel + Telegram bot
#   scripts/cold_and_dark.sh --no-bot        backend + tunnel, without the bot
#   scripts/cold_and_dark.sh --backend-only   backend only
#   scripts/shutdown.sh                      stop what this script started (same as --stop)
#   scripts/cold_and_dark.sh --log           follow the backend's log
#
# Running it again is safe: whatever still works is kept, the rest is started again. That is also
# what to do after changing networks. Expo is not started here: run "npx expo start" in the app, with -c
# when the address changed (the old one stays in Expo's cached bundle otherwise).
#
# The backend runs in the background; its log is shown by --log. The bot token and the webhook
# secret are read from src/.env and are never printed or put on a command line. A bot sends to one
# backend only, so the script asks before taking over a bot that is connected to another backend
# that answers (--force skips the question).
#
# Written for the bash 3.2 that comes with macOS. Needs Node.js and, for the bot, cloudflared
# (brew install cloudflared).

set -u

NO_BOT=0
BACKEND_ONLY=0
STOP=0
FORCE=0
FOLLOW_LOG=0
PORT=""

while [ $# -gt 0 ]; do
	case "$1" in
		--no-bot) NO_BOT=1 ;;
		--backend-only) BACKEND_ONLY=1 ;;
		--stop) STOP=1 ;;
		--force) FORCE=1 ;;
		--log) FOLLOW_LOG=1 ;;
		--port) shift; PORT="${1:-}" ;;
		-h|--help) sed -n '2,20p' "$0"; exit 0 ;;
		*) echo "Unknown option: $1 (see --help)"; exit 2 ;;
	esac
	shift
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$SCRIPT_DIR/../src" && pwd)"
ENV_FILE="$SRC/.env"
STARTED=$(date +%s)

# the app is the repo next to this one; a teammate may have cloned the backend alone
FRONTEND="$(cd "$SCRIPT_DIR/../../Qadhely_Frontend" 2>/dev/null && pwd || true)"


# ---------------------------------------------------------------- output

if [ -t 1 ]; then RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; GREY=$'\033[90m'; CYAN=$'\033[36m'; OFF=$'\033[0m'
else RED=""; GREEN=""; YELLOW=""; GREY=""; CYAN=""; OFF=""; fi

elapsed() { echo $(( $(date +%s) - STARTED )); }
step() { printf '[%3ss] %s\n' "$(elapsed)" "$1"; }
good() { printf '       %sOK  %s%s\n' "$GREEN" "$1" "$OFF"; }
note() { printf '       %s%s%s\n' "$GREY" "$1" "$OFF"; }

fail() {
	printf '\n       %sFAILED  %s%s\n' "$RED" "$1" "$OFF"
	[ -n "${2:-}" ] && printf '       %s%s%s\n' "$YELLOW" "$2" "$OFF"
	exit 1
}


# ---------------------------------------------------------------- settings

# KEY=value, KEY="value" and KEY='value'; the last one wins, comments are ignored
env_value() {
	local line value
	line=$(grep -E "^[[:space:]]*$1[[:space:]]*=" "$ENV_FILE" 2>/dev/null | tail -n 1) || true
	value="${line#*=}"
	value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
	case "$value" in
		\"*) value="${value#\"}"; value="${value%%\"*}" ;;
		\'*) value="${value#\'}"; value="${value%%\'*}" ;;
		*) value="$(printf '%s' "$value" | sed -e 's/[[:space:]]#.*$//')" ;;
	esac
	printf '%s' "$value"
}

# Sets KEY=value in an .env file and leaves everything else in it alone. True when the file
# changed. Not "sed -i": macOS has the BSD sed, which wants "sed -i ''", and Linux the GNU one.
set_env_value() {
	local file="$1" key="$2" value="$3" result

	result="$(node -e '
		const fs = require("fs");
		const [file, key, value] = process.argv.slice(1);
		const text = fs.readFileSync(file, "utf8");
		const line = `${key}=${value}`;
		const pattern = new RegExp(`^\\s*${key}\\s*=`);
		let found = false;
		const lines = text.split(/\r?\n/).map((current) => {
			if (!pattern.test(current)) return current;
			found = true;
			return current === line ? current : line;
		});
		if (!found) lines.push(line);
		const wanted = lines.join("\n");
		if (wanted === text) {
			process.stdout.write("same");
		}
		else {
			fs.writeFileSync(file, wanted);
			process.stdout.write("changed");
		}
	' "$1" "$2" "$3")"

	[ "$result" = changed ]
}


[ -f "$ENV_FILE" ] || fail "src/.env was not found." "Copy src/.env.example to src/.env and fill it in."

if [ -z "$PORT" ]; then PORT="$(env_value PORT)"; fi
case "$PORT" in ''|*[!0-9]*) PORT=3000 ;; esac

LOCAL="http://127.0.0.1:$PORT"
WORK="${TMPDIR:-/tmp}"; WORK="${WORK%/}/qadhely-backend-$PORT"
mkdir -p "$WORK"


# ---------------------------------------------------------------- what was started last time

# a process id can be reused by another program, so its start time is saved with it
record() { printf '%s %s\n' "$1" "$(ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ')" > "$WORK/$2.pid"; }

recorded_pid() {
	local file="$WORK/$1.pid" pid start
	[ -f "$file" ] || return 1
	read -r pid start < "$file"
	[ -n "$pid" ] || return 1
	[ "$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ')" = "$start" ] || return 1
	printf '%s' "$pid"
}

# the process and everything it started
kill_tree() {
	local child
	for child in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$child"; done
	kill "$1" 2>/dev/null
}

# true when there was something to stop
stop_recorded() {
	local pid
	pid="$(recorded_pid "$1")" || { rm -f "$WORK/$1.pid"; return 1; }
	kill_tree "$pid"
	sleep 1
	rm -f "$WORK/$1.pid"
	return 0
}


# ---------------------------------------------------------------- stop / log

if [ "$STOP" = 1 ]; then
	if stop_recorded tunnel; then echo "Tunnel stopped."; else echo "No tunnel started by this script is running."; fi
	if stop_recorded backend; then echo "Backend stopped."; else echo "No backend started by this script is running."; fi
	exit 0
fi

if [ "$FOLLOW_LOG" = 1 ]; then
	[ -f "$WORK/backend.log" ] || fail "There is no backend log yet." "Start the backend first."
	exec tail -n 40 -f "$WORK/backend.log"
fi


# ---------------------------------------------------------------- HTTP

DOH=""
curl --help all 2>/dev/null | grep -q -- '--doh-url' && DOH="--doh-url https://1.1.1.1/dns-query"

# IPv4 only, because IPv6 is unreliable on some networks. The request is given to curl on its
# standard input, so a token never shows up in the list of running processes.
# Sets HTTP_STATUS (0 = no answer), HTTP_BODY and CURL_EXIT.
http() {
	local timeout="$1" public_dns="$2"; shift 2
	local out="$WORK/response.txt" code doh=""
	[ "$public_dns" = 1 ] && doh="$DOH"
	rm -f "$out"
	# shellcheck disable=SC2086
	code=$(printf '%s\n' "$@" | curl -4 -s -K - --max-time "$timeout" -o "$out" -w '%{http_code}' $doh)
	CURL_EXIT=$?
	HTTP_STATUS="${code:-0}"
	case "$HTTP_STATUS" in ''|*[!0-9]*) HTTP_STATUS=0 ;; esac
	HTTP_BODY="$(cat "$out" 2>/dev/null)"
	rm -f "$out"
}

# true when a Qadhely backend answers at this address
backend_answers() {
	http 8 "${2:-0}" "url = \"$1/\""
	[ "$HTTP_STATUS" = 200 ] && printf '%s' "$HTTP_BODY" | grep -q 'API is running'
}

# Is a Qadhely webhook at this address? It refuses a request that has no secret.
#   live     it answered, as a Qadhely webhook does
#   dead     the address is gone (no such name), or its tunnel has nothing behind it (502, 530)
#   unknown  it did not answer in time, or answered something else: never assume it is gone
webhook_state() {
	local state="unknown" try gone
	for try in 1 2 3; do
		http 10 1 "url = \"$1\"" 'header = "Content-Type: application/json"' 'data = "{}"'
		[ "$HTTP_STATUS" = 401 ] && { echo live; return; }
		gone=0
		{ [ "$CURL_EXIT" = 6 ] || [ "$HTTP_STATUS" = 502 ] || [ "$HTTP_STATUS" = 530 ]; } && gone=1
		if [ "$gone" = 1 ] && { [ "$try" = 1 ] || [ "$state" = dead ]; }; then state=dead; else state=unknown; fi
		sleep 0.5
	done
	echo "$state"
}

# the value at a dotted path in a JSON text, using Node (always installed for this project)
json() {
	node -e '
		let text = ""; process.stdin.on("data", (c) => (text += c)).on("end", () => {
			try { let v = JSON.parse(text); for (const k of process.argv[1].split(".")) v = v == null ? v : v[k];
				process.stdout.write(v == null ? "" : String(v)); } catch { }
		});' "$1"
}

# one Telegram method, tried again when the connection drops; never shows the token
# usage: telegram METHOD [key value]...   prints the JSON answer
telegram() {
	local method="$1" try; shift
	local config=("url = \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/$method\"")
	while [ $# -ge 2 ]; do config+=("data-urlencode = \"$1=$2\""); shift 2; done

	for try in 1 2 3 4 5; do
		http 12 0 "${config[@]}"
		[ "$HTTP_STATUS" != 0 ] && break
		sleep 1
	done

	[ "$HTTP_STATUS" = 0 ] && fail "Telegram could not be reached." "Check the internet connection, then run this again."
	{ [ "$HTTP_STATUS" = 401 ] || [ "$HTTP_STATUS" = 404 ]; } && fail "Telegram refused the bot token." "Check TELEGRAM_BOT_TOKEN in src/.env."
	[ "$(printf '%s' "$HTTP_BODY" | json ok)" = "true" ] || fail "Telegram answered $HTTP_STATUS to $method." "$(printf '%s' "$HTTP_BODY" | json description)"
	printf '%s' "$HTTP_BODY"
}


# ---------------------------------------------------------------- checks

printf '%sCold and Dark - Qadhely backend%s\n\n' "$CYAN" "$OFF"
step "Checking the setup"

command -v node >/dev/null || fail "Node.js was not found." "Install it from nodejs.org."
command -v npm >/dev/null || fail "npm was not found." "Install Node.js from nodejs.org."
[ -d "$SRC/node_modules" ] || fail "The packages are not installed." "Run 'npm install' in src first."

# the bot's settings, only when the bot runs
if [ "$BACKEND_ONLY" = 0 ] && [ "$NO_BOT" = 0 ]; then
	TELEGRAM_BOT_TOKEN="$(env_value TELEGRAM_BOT_TOKEN)"
	TELEGRAM_WEBHOOK_SECRET="$(env_value TELEGRAM_WEBHOOK_SECRET)"

	[ -n "$TELEGRAM_BOT_TOKEN" ] || fail "TELEGRAM_BOT_TOKEN is missing in src/.env." "Add it, or use --no-bot to start without the bot."
	[ -n "$TELEGRAM_WEBHOOK_SECRET" ] || fail "TELEGRAM_WEBHOOK_SECRET is missing in src/.env." "Add it, or use --no-bot to start without the bot."
	[[ "$TELEGRAM_BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || fail "TELEGRAM_BOT_TOKEN does not look like a bot token."
	[[ "$TELEGRAM_WEBHOOK_SECRET" =~ ^[A-Za-z0-9_-]{1,256}$ ]] || fail "TELEGRAM_WEBHOOK_SECRET may only have letters, digits, _ and -."
fi

# the tunnel, which the bot needs and the invite link's address comes from
if [ "$BACKEND_ONLY" = 0 ]; then
	CLOUDFLARED="$(command -v cloudflared || true)"
	for candidate in /opt/homebrew/bin/cloudflared /usr/local/bin/cloudflared; do
		[ -z "$CLOUDFLARED" ] && [ -x "$candidate" ] && CLOUDFLARED="$candidate"
	done
	[ -n "$CLOUDFLARED" ] || fail "cloudflared was not found." "Install it: brew install cloudflared"
fi

good "Settings and tools"


# ---------------------------------------------------------------- 1. backend

# Starts the backend, or starts it again after the address it reads has changed: the running
# process read src/.env when it started, and nodemon does not watch .env, so it has to be restarted.
start_backend() {
	step "Backend on port $PORT"

	if [ "${1:-0}" != 1 ] && backend_answers "$LOCAL"; then
		good "Already running"
		return 0
	fi

	stop_recorded backend || true

	lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1 && fail "Port $PORT is used by another program." "Close it, then run this again."

	LOG="$WORK/backend.log"
	ready=0
	problem=""

	for try in 1 2 3; do
		: > "$LOG"

		# in the background; "scripts/cold_and_dark.sh --log" shows its output
		( cd "$SRC" && NODE_OPTIONS="${NODE_OPTIONS:-} --dns-result-order=ipv4first" PORT="$PORT" \
			nohup npm run dev < /dev/null >> "$LOG" 2>&1 & echo $! > "$WORK/new.pid" )
		record "$(cat "$WORK/new.pid")" backend
		rm -f "$WORK/new.pid"

		problem="it did not connect to the database in 45 seconds"
		deadline=$(( $(date +%s) + 45 ))

		while [ "$(date +%s)" -lt "$deadline" ]; do
			sleep 0.5
			if grep -q 'MongoDB atlas connected' "$LOG" && backend_answers "$LOCAL"; then ready=1; break; fi
			grep -q 'Failed to connect to DB' "$LOG" && { problem="it could not connect to the database"; break; }
			grep -qE 'app crashed|npm error|ERR!' "$LOG" && { problem="it crashed while starting"; break; }
			recorded_pid backend >/dev/null || { problem="it stopped"; break; }
		done

		[ "$ready" = 1 ] && break
		note "Try $try: $problem"
		[ "$try" -lt 3 ] && stop_recorded backend
	done

	[ "$ready" = 1 ] || fail "The backend did not start." "See why with: scripts/cold_and_dark.sh --log"
	good "Running, database connected"
}

start_backend 0

if [ "$BACKEND_ONLY" = 1 ]; then
	printf '\n%sReady for taxi in %s seconds (backend only): %s%s\n' "$GREEN" "$(elapsed)" "$LOCAL" "$OFF"
	echo "  Log       scripts/cold_and_dark.sh --log"
	echo "  Stop      scripts/shutdown.sh"
	exit 0
fi


# ---------------------------------------------------------------- 2. tunnel

step "Tunnel"

URL=""
SAVED_URL="$(cat "$WORK/url" 2>/dev/null || true)"

if [ -n "$SAVED_URL" ] && recorded_pid tunnel >/dev/null && backend_answers "$SAVED_URL" 1; then
	URL="$SAVED_URL"
	good "Still working: $URL"
else
	stop_recorded tunnel || true
	TUNNEL_LOG="$WORK/tunnel.log"

	for try in 1 2 3; do
		: > "$TUNNEL_LOG"
		nohup "$CLOUDFLARED" tunnel --no-autoupdate --edge-ip-version 4 --logfile "$TUNNEL_LOG" --url "$LOCAL" \
			< /dev/null > /dev/null 2>&1 &
		record $! tunnel

		candidate=""
		deadline=$(( $(date +%s) + 40 ))

		while [ "$(date +%s)" -lt "$deadline" ] && recorded_pid tunnel >/dev/null; do
			sleep 0.5
			found="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | grep -v '^https://api\.' | tail -n 1)"
			[ -n "$found" ] && candidate="$found"
			if [ -n "$candidate" ] && grep -q 'Registered tunnel connection' "$TUNNEL_LOG" && backend_answers "$candidate" 1; then
				URL="$candidate"; break
			fi
		done

		[ -n "$URL" ] && break
		note "Try $try: the tunnel did not connect"
		stop_recorded tunnel || true
	done

	[ -n "$URL" ] || fail "The tunnel did not connect." "Check the internet connection. Some networks block it: try a phone hotspot. Log: $TUNNEL_LOG"
	good "$URL reaches the backend"
fi


# ---------------------------------------------------------------- 2b. the address the app and the shared link use

# US 06: a chat app only turns a real domain into a link that can be tapped, not
# http://192.168.x.x:3000, and the tunnel's address is a domain that reaches the backend from
# anywhere. So the app and the shared invite link both use it: the app is told where to call, and the
# backend is told what to put in the link. One place writes both, because they have to agree.
step "Address for the app and the invite link"

ADDRESS_CHANGED=0
set_env_value "$ENV_FILE" INVITE_LINK_DEV "$URL" && ADDRESS_CHANGED=1
good "INVITE_LINK_DEV is $URL"

APP_ADDRESS_CHANGED=0
if [ -n "$FRONTEND" ]; then
	# EXPO_PUBLIC_ values are copied into the bundle, and Expo keeps the bundle in its cache: a reload
	# or a plain restart can keep the old address, so the cache has to be cleared
	if set_env_value "$FRONTEND/.env" EXPO_PUBLIC_API_URL "$URL"; then
		APP_ADDRESS_CHANGED=1
		note "The app's address changed: restart Expo with  npx expo start -c  (a reload is not enough)"
	fi
	good "EXPO_PUBLIC_API_URL is $URL"
else
	note "Qadhely_Frontend was not found: set EXPO_PUBLIC_API_URL=$URL in its .env"
fi

if [ "$ADDRESS_CHANGED" = 1 ] && backend_answers "$LOCAL"; then
	# the running backend read the old address when it started, and nodemon does not watch .env
	start_backend 1
	good "Backend restarted to use it"
fi

if [ "$NO_BOT" = 1 ]; then
	printf '\n%sReady for taxi in %s seconds (without the Telegram bot): %s%s\n' "$GREEN" "$(elapsed)" "$URL" "$OFF"
	echo "  Backend   $LOCAL"
	echo "  Tunnel    $URL"
	[ "$APP_ADDRESS_CHANGED" = 1 ] && printf '%s  App       new address: restart Expo with  npx expo start -c%s\n' "$YELLOW" "$OFF"
	echo "  Stop      scripts/shutdown.sh"
	exit 0
fi

[ "$(webhook_state "$URL/webhooks/telegram")" = live ] || fail "The Telegram webhook does not refuse requests without the secret." "The backend may be running without the Telegram code."
good "The webhook refuses requests without the secret"


# ---------------------------------------------------------------- 3. Telegram

step "Telegram bot"

BOT="$(telegram getMe | json result.username)"
WANTED="$URL/webhooks/telegram"
CURRENT="$(telegram getWebhookInfo | json result.url)"

if [ "$CURRENT" != "$WANTED" ]; then

	# Connected to an address this script did not open itself, and not certainly gone: it can be a
	# teammate's computer
	other=dead
	if [ -n "$CURRENT" ] && [ "$FORCE" = 0 ] && [ "$CURRENT" != "$SAVED_URL/webhooks/telegram" ]; then other="$(webhook_state "$CURRENT")"; fi

	if [ "$other" != dead ]; then
		if [ "$other" = live ]; then printf '       %s@%s is connected to another backend that is running now:%s\n' "$YELLOW" "$BOT" "$OFF"
		else printf '       %s@%s is connected to another address, and it is not clear if it is in use:%s\n' "$YELLOW" "$BOT" "$OFF"; fi
		printf '       %s%s%s\n' "$YELLOW" "$CURRENT" "$OFF"
		printf '       Take it over? It will stop working there (y/N) '
		answer=""
		read -r answer < /dev/tty 2>/dev/null || read -r answer || true
		case "$answer" in y|Y|yes|YES) ;; *) fail "The bot was left as it was." "The backend and the tunnel are running. Use your own bot's token, or run this again and answer y." ;; esac
	fi
fi

# also when the address is right: the secret in .env may have changed since
telegram setWebhook url "$WANTED" secret_token "$TELEGRAM_WEBHOOK_SECRET" > /dev/null
[ "$(telegram getWebhookInfo | json result.url)" = "$WANTED" ] || fail "Telegram did not save the new address." "Run this again."

printf '%s' "$URL" > "$WORK/url"
good "@$BOT is connected"

printf '\n%sReady for taxi in %s seconds.%s\n' "$GREEN" "$(elapsed)" "$OFF"
echo "  Backend   $LOCAL"
echo "  Tunnel    $URL"
echo "  Bot       @$BOT  (send /items to check)"
[ "$APP_ADDRESS_CHANGED" = 1 ] && printf '%s  App       new address: restart Expo with  npx expo start -c%s\n' "$YELLOW" "$OFF"
echo "  Log       scripts/cold_and_dark.sh --log"
echo "  Stop      scripts/shutdown.sh"
exit 0
