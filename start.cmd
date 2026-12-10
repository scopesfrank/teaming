@echo off
rem ============================================================
rem  Teaming starten: Server (http, Port 8010) + Cloudflare-Tunnel
rem  Doppelklick -> das Fenster zeigt die oeffentliche https-Adresse.
rem  Fenster offen lassen! Schliessen beendet Tunnel und Server.
rem ============================================================
cd /d "%~dp0"

echo [1/2] Teaming-Server starten ...
set TEAMING_HTTP=1
start "Teaming Server" /min "C:\Program Files\nodejs\node.exe" server.js

echo [2/2] Cloudflare-Tunnel starten (Adresse erscheint gleich) ...
echo.
"C:\Users\User\Hermes\tools\cloudflared.exe" tunnel --url http://localhost:8010 --no-autoupdate

echo.
echo Tunnel beendet. Server laeuft evtl. noch - Fenster "Teaming Server" schliessen.
pause
