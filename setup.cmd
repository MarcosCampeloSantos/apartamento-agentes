@echo off
REM Apartamento de Agentes - 1 clique (duplo clique ou "setup.cmd [porta]"):
REM valida node -> runtime vendorizado -> stack (start-site.ps1) -> abre o navegador.
cd /d "%~dp0"
set "PORTA=%~1"
if "%PORTA%"=="" set "PORTA=3000"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo [ERRO] node.exe nao encontrado - instale Node.js 22+ em https://nodejs.org e rode de novo.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-runtime.ps1"
if errorlevel 1 (
  echo [ERRO] install-runtime falhou - veja a mensagem acima.
  pause
  exit /b 1
)
if "%PORTA%"=="3000" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-site.ps1"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-site.ps1" -SitePort %PORTA%
)
start "" "http://localhost:%PORTA%"
echo.
echo Pronto: http://localhost:%PORTA% - para parar, use o launcher do site ou o atalho "Site dos bots".
pause