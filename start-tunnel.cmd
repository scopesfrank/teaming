@echo off
rem ============================================================
rem  Nur den Cloudflare-Tunnel starten (Server muss laufen).
rem  Die oeffentliche https-Adresse wird zusaetzlich in cf-tunnel.log
rem  geschrieben, damit sie auch ohne Blick ins Fenster bekannt ist.
rem  Fenster offen lassen! Schliessen beendet den Tunnel.
rem ============================================================
cd /d "%~dp0"
"C:\Users\User\Hermes\tools\cloudflared.exe" tunnel --url http://localhost:8010 --no-autoupdate > "%~dp0cf-tunnel.log" 2>&1
