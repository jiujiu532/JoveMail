@echo off
setlocal EnableExtensions
cd /d "%~dp0web"
if errorlevel 1 (
  echo [ERROR] web folder not found
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] node not found
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [INFO] npm install ...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed
    pause
    exit /b 1
  )
)

echo ========================================
echo  JoveMail frontend
echo  URL: http://127.0.0.1:5173/
echo  Need API running first: start-api.bat
echo ========================================
echo.

start "" "http://127.0.0.1:5173/"
call npm run dev -- --host 127.0.0.1 --port 5173
pause