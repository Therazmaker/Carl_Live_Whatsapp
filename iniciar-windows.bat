@echo off
chcp 65001 >nul
title WhatsApp + Gemini Live PC

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js no esta instalado.
    echo Descargalo gratis desde https://nodejs.org (version LTS 20 o superior).
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo Instalando dependencias por primera vez...
    call npm install
    if %errorlevel% neq 0 (
        echo [ERROR] Fallo npm install.
        pause
        exit /b 1
    )
)

if not exist ".env" (
    copy .env.example .env >nul
    echo Se creo .env desde .env.example. Puedes pegar tu GEMINI_API_KEY ahi o directamente en la web.
)

echo Abriendo http://localhost:3000 en tu navegador...
start "" http://localhost:3000

node server/index.js
pause
