# Cold and Dark - takes the Qadhely backend from cold and dark to ready for taxi.
# (Windows PowerShell 5.1 or newer.)
#
#   cold_and_dark.cmd                 backend + tunnel + Telegram bot
#   cold_and_dark.cmd -NoBot          backend + tunnel, without the bot
#   cold_and_dark.cmd -BackendOnly     backend only
#   "Shutdown.cmd"                    stop what this script started
#
# Running it again is safe: whatever still works is kept, the rest is started again. That is also
# what to do after changing networks. Expo is not started here: run "npx expo start" in the app, with -c
# when the address changed (the old one stays in Expo's cached bundle otherwise).
#
# The bot token and the webhook secret are read from src\.env and are never printed or put on a
# command line. A bot sends to one backend only, so the script asks before taking over a bot that is
# connected to another backend that answers (use -Force to skip the question).
#
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.

param(
	[switch]$NoBot,          # the tunnel and the address, but no Telegram bot
	[switch]$BackendOnly,    # no tunnel, no address, no bot
	[switch]$Stop,
	[switch]$Force,
	[int]$Port = 0      # 0 = PORT from src\.env, or 3000
)

$ErrorActionPreference = "Stop"
$OutputEncoding = New-Object System.Text.ASCIIEncoding

# in a UTF-8 console, Windows PowerShell puts a byte order mark before text piped to a program
try { [Console]::InputEncoding = New-Object System.Text.ASCIIEncoding } catch { }

$Src = (Resolve-Path (Join-Path $PSScriptRoot "..\src")).Path
$EnvFile = Join-Path $Src ".env"

# the app is the repo next to this one; a teammate may have cloned the backend alone
$Frontend = (Join-Path (Split-Path $PSScriptRoot -Parent) "..\Qadhely_Frontend")
if (Test-Path -LiteralPath $Frontend) { $Frontend = (Resolve-Path -LiteralPath $Frontend).Path } else { $Frontend = $null }
$Started = Get-Date


# ---------------------------------------------------------------- output

function Write-Step($text) { Write-Host ("[{0,3:N0}s] {1}" -f ((Get-Date) - $Started).TotalSeconds, $text) }
function Write-Good($text) { Write-Host "       OK  $text" -ForegroundColor Green }
function Write-Note($text) { Write-Host "       $text" -ForegroundColor DarkGray }

function Stop-WithError($text, $hint) {
	Write-Host "`n       FAILED  $text" -ForegroundColor Red
	if ($hint) { Write-Host "       $hint" -ForegroundColor Yellow }
	exit 1
}


# ---------------------------------------------------------------- settings

# KEY=value, KEY="value" and KEY='value'; comments and everything else are ignored
function Read-EnvFile($path) {
	$values = @{}
	foreach ($line in Get-Content -LiteralPath $path -Encoding UTF8) {
		if ($line -match '^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$') {
			$key = $matches[1]
			$value = $matches[2]
			if ($value -match '^"([^"]*)"') { $value = $matches[1] }
			elseif ($value -match "^'([^']*)'") { $value = $matches[1] }
			else { $value = ($value -replace '\s+#.*$', '').Trim() }
			$values[$key] = $value
		}
	}
	return $values
}

# Sets KEY=value in an .env file and leaves everything else in it alone. True when the file
# changed. Written without a byte order mark: dotenv reads the first key as part of the value
# otherwise, and nothing says which file it was.
function Set-EnvValue($path, $key, $value) {
	$lines = @(Get-Content -LiteralPath $path -Encoding UTF8)
	$wanted = "$key=$value"
	$found = $false
	$changed = $false

	for ($index = 0; $index -lt $lines.Count; $index++) {
		if ($lines[$index] -match "^\s*$([regex]::Escape($key))\s*=") {
			$found = $true
			if ($lines[$index].Trim() -ne $wanted) { $lines[$index] = $wanted; $changed = $true }
		}
	}

	if (-not $found) { $lines += $wanted; $changed = $true }

	if ($changed) {
		[System.IO.File]::WriteAllLines($path, $lines, (New-Object System.Text.UTF8Encoding($false)))
	}

	return $changed
}

if (-not (Test-Path -LiteralPath $EnvFile)) { Stop-WithError "src\.env was not found." "Copy src\.env.example to src\.env and fill it in." }

$Settings = Read-EnvFile $EnvFile

if ($Port -eq 0) { $Port = if ($Settings.PORT -match '^\d+$') { [int]$Settings.PORT } else { 3000 } }

$Local = "http://127.0.0.1:$Port"
$Work = Join-Path $env:TEMP "qadhely-backend-$Port"
$StateFile = Join-Path $Work "state.json"
New-Item -ItemType Directory -Force $Work | Out-Null


# ---------------------------------------------------------------- what was started last time

function Read-State {
	if (Test-Path $StateFile) {
		try { return Get-Content $StateFile -Raw | ConvertFrom-Json } catch { }
	}
	return [pscustomobject]@{ backend = $null; tunnel = $null; url = $null }
}

function Save-State { $State | ConvertTo-Json | Set-Content -Path $StateFile -Encoding ASCII }

function New-ProcessRecord($process) {
	return [pscustomobject]@{ id = $process.Id; start = $process.StartTime.ToUniversalTime().Ticks.ToString() }
}

# a process id can be reused by another program, so the start time has to match too
function Get-RecordedProcess($record) {
	if (-not $record) { return $null }
	$process = Get-Process -Id $record.id -ErrorAction SilentlyContinue
	if (-not $process) { return $null }
	try { if ($process.StartTime.ToUniversalTime().Ticks.ToString() -eq $record.start) { return $process } } catch { }
	return $null
}

# the process and everything it started; true when there was something to stop
function Stop-Recorded($record) {
	$process = Get-RecordedProcess $record
	if (-not $process) { return $false }
	& cmd.exe /c "taskkill /PID $($process.Id) /T /F >nul 2>&1"
	return $true
}

$State = Read-State


# ---------------------------------------------------------------- stop

if ($Stop) {
	$tunnel = Stop-Recorded $State.tunnel
	$backend = Stop-Recorded $State.backend
	$State.tunnel = $null
	$State.backend = $null
	Save-State
	Write-Host $(if ($tunnel) { "Tunnel stopped." } else { "No tunnel started by this script is running." })
	Write-Host $(if ($backend) { "Backend stopped." } else { "No backend started by this script is running." })
	exit 0
}


# ---------------------------------------------------------------- HTTP

# IPv4 only, because IPv6 is unreliable on some networks. A request is passed to curl on its standard
# input, so a token never shows up in the list of running processes. Returns { status, body };
# status 0 means there was no answer.
function Invoke-Curl([string[]]$config, [int]$timeout = 12, [switch]$PublicDns) {
	$out = Join-Path $Work "response.txt"
	Remove-Item $out -ErrorAction SilentlyContinue

	$arguments = @("-4", "-s", "-K", "-", "--max-time", "$timeout", "-o", $out, "-w", "%{http_code}")

	# a brand new tunnel name: ask a public DNS server, so that Windows does not remember "not found"
	if ($PublicDns) { $arguments += @("--doh-url", "https://1.1.1.1/dns-query") }

	$code = ($config -join "`n") | & curl.exe @arguments
	$exit = $LASTEXITCODE
	$status = if ("$code" -match '(\d{3})$') { [int]$matches[1] } else { 0 }
	$body = if (Test-Path $out) { [string](Get-Content $out -Raw -Encoding UTF8) } else { "" }
	Remove-Item $out -ErrorAction SilentlyContinue

	return [pscustomobject]@{ status = $status; body = $body; exit = $exit }
}

# true when a Qadhely backend answers at this address
function Test-Backend($base, [switch]$PublicDns) {
	$answer = Invoke-Curl @("url = `"$base/`"") 8 -PublicDns:$PublicDns
	return $answer.status -eq 200 -and $answer.body -match 'API is running'
}

# Is a Qadhely webhook at this address? It refuses a request that has no secret.
#   live     it answered, as a Qadhely webhook does
#   dead     the address is gone (no such name), or its tunnel has nothing behind it (502, 530)
#   unknown  it did not answer in time, or answered something else: never assume it is gone
function Get-WebhookState($url) {
	$state = "unknown"

	for ($try = 1; $try -le 3; $try++) {
		$answer = Invoke-Curl @("url = `"$url`"", "header = `"Content-Type: application/json`"", "data = `"{}`"") 10 -PublicDns

		if ($answer.status -eq 401) { return "live" }

		$gone = $answer.exit -eq 6 -or $answer.status -eq 502 -or $answer.status -eq 530
		$state = if ($gone -and ($try -eq 1 -or $state -eq "dead")) { "dead" } else { "unknown" }

		Start-Sleep -Milliseconds 500
	}

	return $state
}

# one Telegram method, tried again when the connection drops; never shows the token
function Invoke-Telegram($method, [hashtable]$fields = @{}) {
	$config = @("url = `"https://api.telegram.org/bot$($Settings.TELEGRAM_BOT_TOKEN)/$method`"")
	foreach ($key in $fields.Keys) { $config += "data-urlencode = `"$key=$($fields[$key])`"" }

	for ($try = 1; $try -le 5; $try++) {
		$answer = Invoke-Curl $config
		if ($answer.status -ne 0) { break }
		Start-Sleep -Seconds 1
	}

	if ($answer.status -eq 0) { Stop-WithError "Telegram could not be reached." "Check the internet connection, then run this again." }
	if ($answer.status -eq 401 -or $answer.status -eq 404) { Stop-WithError "Telegram refused the bot token." "Check TELEGRAM_BOT_TOKEN in src\.env." }

	try { $data = $answer.body | ConvertFrom-Json } catch { $data = $null }
	if (-not $data -or -not $data.ok) { Stop-WithError "Telegram answered $($answer.status) to $method." $data.description }
	return $data.result
}


# ---------------------------------------------------------------- checks

Write-Host "Cold and Dark - Qadhely backend`n" -ForegroundColor Cyan
Write-Step "Checking the setup"

foreach ($tool in "npm.cmd", "curl.exe") {
	if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Stop-WithError "$tool was not found." "Install Node.js (npm); curl is part of Windows 10 and newer." }
}

if (-not (Test-Path (Join-Path $Src "node_modules"))) { Stop-WithError "The packages are not installed." "Run 'npm install' in src first." }

# the bot's settings, only when the bot runs
if (-not $BackendOnly -and -not $NoBot) {
	foreach ($key in "TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET") {
		if (-not $Settings[$key]) { Stop-WithError "$key is missing in src\.env." "Add it, or use -NoBot to start without the bot." }
	}

	if ($Settings.TELEGRAM_BOT_TOKEN -notmatch '^\d+:[A-Za-z0-9_-]+$') { Stop-WithError "TELEGRAM_BOT_TOKEN does not look like a bot token." }
	if ($Settings.TELEGRAM_WEBHOOK_SECRET -notmatch '^[A-Za-z0-9_-]{1,256}$') { Stop-WithError "TELEGRAM_WEBHOOK_SECRET may only have letters, digits, _ and -." }
}

# the tunnel, which the bot needs and the invite link's address comes from
if (-not $BackendOnly) {
	# not on the PATH of a terminal that was open while it was being installed
	$Cloudflared = @(
		(Get-Command cloudflared.exe -ErrorAction SilentlyContinue | ForEach-Object Source),
		"${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe",
		"$env:ProgramFiles\cloudflared\cloudflared.exe"
	) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

	if (-not $Cloudflared) { Stop-WithError "cloudflared was not found." "Install it: winget install Cloudflare.cloudflared" }
}

Write-Good "Settings and tools"


# ---------------------------------------------------------------- 1. backend

function Test-PortInUse { return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) }

# Starts the backend, or starts it again after the address it reads has changed: the running
# process read src\.env at start, and nodemon does not watch it, so it has to be restarted.
function Start-Backend([switch]$Restart) {

Write-Step "Backend on port $Port"

if (-not $Restart -and (Test-Backend $Local)) {
	Write-Good "Already running"
}
else {
	# what is left of an earlier start that did not work
	if (Stop-Recorded $State.backend) { Start-Sleep -Seconds 1 }

	if (Test-PortInUse) { Stop-WithError "Port $Port is used by another program." "Close it, then run this again." }

	$log = Join-Path $Work "backend.log"
	$ready = $false

	for ($try = 1; $try -le 3 -and -not $ready; $try++) {

		Remove-Item $log -ErrorAction SilentlyContinue

		# its own window: the log stays visible and Ctrl+C stops it. The output is also written to a
		# file, where this script reads that the database is connected.
		$quotedLog = $log.Replace("'", "''")
		$command = "`$host.UI.RawUI.WindowTitle = 'Qadhely backend'; npm run dev 2>&1 | ForEach-Object { `"`$_`" } | Tee-Object -FilePath '$quotedLog'"
		$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))

		$oldOptions = $env:NODE_OPTIONS
		$oldPort = $env:PORT
		try {
			$env:NODE_OPTIONS = ("$oldOptions --dns-result-order=ipv4first").Trim()
			$env:PORT = "$Port"
			$window = Start-Process powershell.exe -WorkingDirectory $Src -PassThru -WindowStyle Minimized `
				-ArgumentList @("-NoProfile", "-NoExit", "-EncodedCommand", $encoded)
		}
		finally {
			$env:NODE_OPTIONS = $oldOptions
			$env:PORT = $oldPort
		}

		$State.backend = New-ProcessRecord $window
		Save-State

		$deadline = (Get-Date).AddSeconds(45)
		$problem = "it did not connect to the database in 45 seconds"

		while ((Get-Date) -lt $deadline) {
			Start-Sleep -Milliseconds 500
			$text = if (Test-Path $log) { [string](Get-Content $log -Raw -ErrorAction SilentlyContinue) } else { "" }

			if ($text -match 'MongoDB atlas connected') { $ready = Test-Backend $Local; if ($ready) { break } }
			if ($text -match 'Failed to connect to DB') { $problem = "it could not connect to the database"; break }
			if ($text -match 'app crashed|npm error|ERR!') { $problem = "it crashed while starting"; break }
			if ($window.HasExited) { $problem = "its window was closed"; break }
		}

		if (-not $ready) {
			Write-Note "Try ${try}: $problem"
			if ($try -lt 3) { Stop-Recorded $State.backend | Out-Null; Start-Sleep -Seconds 1 }
		}
	}

	if (-not $ready) { Stop-WithError "The backend did not start." "Look in its window (minimized, 'Qadhely backend') for the reason." }

	Write-Good "Running, database connected"
}

}


Start-Backend

if ($BackendOnly) {
	Write-Host ("`nReady for taxi in {0:N0} seconds (backend only): {1}" -f ((Get-Date) - $Started).TotalSeconds, $Local) -ForegroundColor Green
	exit 0
}


# ---------------------------------------------------------------- 2. tunnel

Write-Step "Tunnel"

$url = $null

if ($State.url -and (Get-RecordedProcess $State.tunnel) -and (Test-Backend $State.url -PublicDns)) {
	$url = $State.url
	Write-Good "Still working: $url"
}
else {
	Stop-Recorded $State.tunnel | Out-Null

	$log = Join-Path $Work "tunnel.log"

	for ($try = 1; $try -le 3 -and -not $url; $try++) {

		Remove-Item $log -ErrorAction SilentlyContinue

		# it writes its own log: with redirected output it would hold on to this script's output
		$tunnel = Start-Process $Cloudflared -PassThru -WindowStyle Hidden `
			-ArgumentList "tunnel --no-autoupdate --edge-ip-version 4 --logfile `"$log`" --url $Local"

		$State.tunnel = New-ProcessRecord $tunnel
		Save-State

		$candidate = $null
		$deadline = (Get-Date).AddSeconds(40)

		while ((Get-Date) -lt $deadline -and -not $tunnel.HasExited) {
			Start-Sleep -Milliseconds 500
			$text = if (Test-Path $log) { [string](Get-Content $log -Raw -ErrorAction SilentlyContinue) } else { "" }

			foreach ($match in [regex]::Matches($text, 'https://[a-z0-9-]+\.trycloudflare\.com')) {
				if ($match.Value -ne "https://api.trycloudflare.com") { $candidate = $match.Value }
			}

			if ($candidate -and $text -match 'Registered tunnel connection' -and (Test-Backend $candidate -PublicDns)) { $url = $candidate; break }
		}

		if (-not $url) {
			Write-Note "Try ${try}: the tunnel did not connect"
			Stop-Recorded $State.tunnel | Out-Null
		}
	}

	if (-not $url) { Stop-WithError "The tunnel did not connect." "Check the internet connection. Some networks block it: try a phone hotspot. Log: $log" }

	Write-Good "$url reaches the backend"
}


# ---------------------------------------------------------------- 2b. the address the app and the shared link use

# US 06: a chat app only turns a real domain into a link that can be tapped, not
# http://192.168.x.x:3000, and the tunnel's address is a domain that reaches the backend from
# anywhere. So the app and the shared invite link both use it: the app is told where to call, and the
# backend is told what to put in the link. One place writes both, because they have to agree.
Write-Step "Address for the app and the invite link"

$addressChanged = Set-EnvValue $EnvFile "INVITE_LINK_DEV" $url
Write-Good "INVITE_LINK_DEV is $url"

$appAddressChanged = $false
if ($Frontend) {
	# EXPO_PUBLIC_ values are copied into the bundle, and Expo keeps the bundle in its cache: a reload
	# or a plain restart can keep the old address, so the cache has to be cleared
	if (Set-EnvValue (Join-Path $Frontend ".env") "EXPO_PUBLIC_API_URL" $url) {
		$appAddressChanged = $true
		Write-Note "The app's address changed: restart Expo with  npx expo start -c  (a reload is not enough)"
	}
	Write-Good "EXPO_PUBLIC_API_URL is $url"
}
else {
	Write-Note "Qadhely_Frontend was not found: set EXPO_PUBLIC_API_URL=$url in its .env"
}

if ($addressChanged -and (Test-Backend $Local)) {
	# the running backend read the old address when it started, and nodemon does not watch .env
	Start-Backend -Restart
	Write-Good "Backend restarted to use it"
}

if ($NoBot) {
	Write-Host ("`nReady for taxi in {0:N0} seconds (without the Telegram bot): {1}" -f ((Get-Date) - $Started).TotalSeconds, $url) -ForegroundColor Green
	Write-Host "  Backend   $Local"
	Write-Host "  Tunnel    $url"
	if ($appAddressChanged) { Write-Host "  App       new address: restart Expo with  npx expo start -c" -ForegroundColor Yellow }
	Write-Host "  Stop      scripts\Shutdown.cmd"
	exit 0
}

if ((Get-WebhookState "$url/webhooks/telegram") -ne "live") {
	Stop-WithError "The Telegram webhook does not refuse requests without the secret." "The backend may be running without the Telegram code."
}

Write-Good "The webhook refuses requests without the secret"


# ---------------------------------------------------------------- 3. Telegram

Write-Step "Telegram bot"

$bot = (Invoke-Telegram "getMe").username
$wanted = "$url/webhooks/telegram"
$current = [string](Invoke-Telegram "getWebhookInfo").url

if ($current -ne $wanted) {

	# Connected to an address this script did not open itself, and not certainly gone: it can be a
	# teammate's computer
	$other = if ($current -and -not $Force -and $current -ne "$($State.url)/webhooks/telegram") { Get-WebhookState $current } else { "dead" }

	if ($other -ne "dead") {
		Write-Host $(if ($other -eq "live") { "       @$bot is connected to another backend that is running now:" } else { "       @$bot is connected to another address, and it is not clear if it is in use:" }) -ForegroundColor Yellow
		Write-Host "       $current" -ForegroundColor Yellow
		if ((Read-Host "       Take it over? It will stop working there (y/N)") -notmatch '^(y|yes)$') {
			Stop-WithError "The bot was left as it was." "The backend and the tunnel are running. Use your own bot's token, or run this again and answer y."
		}
	}

	Invoke-Telegram "setWebhook" @{ url = $wanted; secret_token = $Settings.TELEGRAM_WEBHOOK_SECRET } | Out-Null

	if ([string](Invoke-Telegram "getWebhookInfo").url -ne $wanted) { Stop-WithError "Telegram did not save the new address." "Run this again." }
}
else {
	# the address is right, but the secret in .env may have changed since
	Invoke-Telegram "setWebhook" @{ url = $wanted; secret_token = $Settings.TELEGRAM_WEBHOOK_SECRET } | Out-Null
}

$State.url = $url
Save-State

Write-Good "@$bot is connected"

Write-Host ("`nReady for taxi in {0:N0} seconds." -f ((Get-Date) - $Started).TotalSeconds) -ForegroundColor Green
Write-Host "  Backend   $Local"
Write-Host "  Tunnel    $url"
Write-Host "  Bot       @$bot  (send /items to check)"
if ($appAddressChanged) { Write-Host "  App       new address: restart Expo with  npx expo start -c" -ForegroundColor Yellow }
Write-Host "  Stop      scripts\Shutdown.cmd"
exit 0
