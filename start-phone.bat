@echo off
REM Runs the app on this PC and gives you a public https link for your phone (free Cloudflare quick tunnel).
REM Needs: Node, Google Chrome, cloudflared (choco install cloudflared, or C:\cloudflared\cloudflared.exe), APP_ACCESS_KEY set in server\.env
setlocal
cd /d "%~dp0web" || exit /b 1
echo Building the page...
call npm run build || (echo Build failed & pause & exit /b 1)

start "Voice Agent server (leave open)" cmd /k "cd /d %~dp0server && set "JOB_SOURCE=naukri" && npm start"
echo Waiting for the server to start...
timeout /t 10 /nobreak >nul

echo.
echo Look for the https://....trycloudflare.com address below. Open it on your phone as  ADDRESS/?key=YOUR_APP_ACCESS_KEY
echo The address changes every time you run this. Leave this window and the server window open.
echo.
set "CF=cloudflared"
where cloudflared >nul 2>nul || set "CF=C:\cloudflared\cloudflared.exe"
if not exist "%CF%" if /i not "%CF%"=="cloudflared" (echo cloudflared not found. Install it first, see the steps in chat. & pause & exit /b 1)
"%CF%" tunnel --url http://localhost:3001
