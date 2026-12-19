@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules" (
  echo 初回起動のため依存パッケージをインストールします...
  call npm install
)

echo お年玉取得競馬 サーバーを起動しています...
start "Otoshidama Keiba Server" cmd /k "npm start"
timeout /t 2 /nobreak >nul
start "" http://localhost:3000
