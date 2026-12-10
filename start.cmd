@echo off
rem ============================================================
rem  Teaming starten: Server (http, Port 8010) + Cloudflare-Tunnel
rem  Doppelklick -> das Fenster zeigt die oeffentliche https-Adresse.
rem  Fenster offen lassen! Schliessen beendet Tunnel und Server.
rem ============================================================
cd /d "%~dp0"

rem cloudflared: aus dem PATH oder relativ zum Repo (Reihenfolge zaehlt)
set "CLOUDFLARED=cloudflared"
if exist "%~dp0tools\cloudflared.exe" set "CLOUDFLARED=%~dp0tools\cloudflared.exe"
if exist "%~dp0..\tools\cloudflared.exe" set "CLOUDFLARED=%~dp0..\tools\cloudflared.exe"

echo [1/2] Teaming-Server starten ...
set TEAMING_HTTP=1
start "Teaming Server" /min node server.js

echo [2/2] Cloudflare-Tunnel starten (Adresse erscheint gleich) ...
echo.
"%CLOUDFLARED%" tunnel --url http://localhost:8010 --no-autoupdate

echo.
echo Tunnel beendet. Server laeuft evtl. noch - Fenster "Teaming Server" schliessen.
pause
