@echo off
rem 처음 설치하거나 코드를 갱신할 때 실행: 빌드 후 앱 창을 연다.
chcp 65001 >nul
cd /d "%~dp0"
set "PATH=%PATH%;%ProgramFiles%\nodejs"
if not exist node_modules call npm install || goto :fail
call npm run build || goto :fail
set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
node scripts\launch.mjs "%BROWSER%"
goto :eof
:fail
echo 실행에 실패했습니다. 위의 오류 내용을 확인하세요.
pause
