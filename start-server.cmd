@echo off
rem ============================================================
rem  Nur den Teaming-Server starten (ohne Tunnel).
rem  Doppelklick oder: cmd /c start-server.cmd
rem  Der Server laeuft in einem eigenen, minimierten Fenster weiter;
rem  Fenster "Teaming Server" schliessen beendet ihn.
rem ============================================================
cd /d "%~dp0"
set TEAMING_HTTP=1
start "Teaming Server" /min "C:\Program Files\nodejs\node.exe" server.js
