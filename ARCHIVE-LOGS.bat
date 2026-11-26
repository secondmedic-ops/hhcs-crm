@echo off
rem Saves Audit trail entries older than 5 days (record changes + access log) to log-archive\<date>\ in this folder,
rem then removes them from the CRM database. Needs SUPABASE_DB_URL in the .env file. Safe to schedule daily.
cd /d "%~dp0"
node scripts\archive-logs.mjs %*
if "%1"=="" pause
