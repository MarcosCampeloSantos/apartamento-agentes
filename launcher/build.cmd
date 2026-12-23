@echo off
cd /d "%~dp0"
if not exist .venv (
  python -m venv .venv
  if errorlevel 1 exit /b 1
  .venv\Scripts\python.exe -m pip install --disable-pip-version-check pyinstaller
  if errorlevel 1 exit /b 1
)
.venv\Scripts\pyinstaller.exe --noconfirm --clean --onefile --windowed --name ApartamentoLauncher --distpath dist --workpath build launcher.py
if errorlevel 1 exit /b 1
echo.
echo OK: dist\ApartamentoLauncher.exe