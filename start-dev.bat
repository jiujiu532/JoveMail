@echo off
setlocal EnableExtensions
cd /d "%~dp0"

echo Starting API in a new window...
start "JoveMail-API" cmd /k "%~dp0start-api.bat"

echo Waiting for API...
timeout /t 5 /nobreak >nul

echo Starting frontend...
call "%~dp0start-frontend.bat"