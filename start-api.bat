@echo off
setlocal EnableExtensions
cd /d "%~dp0"

where go >nul 2>nul
if errorlevel 1 (
  echo [ERROR] go not found in PATH
  pause
  exit /b 1
)

if not exist ".env" (
  echo [ERROR] .env not found. Run install first, or create .env
  pause
  exit /b 1
)

if not defined GOPROXY set "GOPROXY=https://goproxy.cn,direct"
if not defined SECRET_ENCRYPTION_KEY set "SECRET_ENCRYPTION_KEY=local-dev-only-change-me-32b"
if not defined MAIL_STORAGE_ROOT set "MAIL_STORAGE_ROOT=storage\mail"

REM Clear overrides so .env DATABASE_URL is used
set "DATABASE_URL="
set "HTTP_ADDR="
set "SMTP_ADDR="
set "DATABASE_DRIVER="

echo ========================================
echo  JoveMail API
echo  Config: .env
echo  Expect: http://127.0.0.1:3000/api/health
echo  Keep this window OPEN while using UI
echo ========================================
echo.

go run ./cmd/server
echo.
echo [API exited] code=%ERRORLEVEL%
pause