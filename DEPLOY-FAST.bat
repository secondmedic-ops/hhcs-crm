@echo off
rem FAST deploy (about 1-2 minutes): commit, quick checks, production build, new migrations, Cloudflare deploy,
rem live smoke test, push to GitHub. Skips the ~8 minutes of unit tests and rehearsal that SHIP.bat runs on GitHub
rem (GitHub still runs them after the push). Use SHIP.bat for big database changes.
cd /d "%~dp0"
set /p MSG=What did you change?
node scripts\deploy-fast.mjs "%MSG%" --push
pause
