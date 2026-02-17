@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"
title Polymarket BTC 15m - Mission Control
color 0A

:MENU
cls
echo.
echo  ==========================================================
echo    POLYMARKET BTC 15m - MISSION CONTROL
echo  ==========================================================
echo.
echo    [1] Run Shadow Mode (all strategies, no legacy)
echo    [2] Analyze Performance
echo    [3] Check Logs
echo    [4] Live Monitor
echo    [5] Stop Shadow Mode
echo    [6] Exit
echo.
call :SHOW_STATUS
echo.
set /p choice="  Select option [1-6]: "

if "%choice%"=="1" goto SHADOW
if "%choice%"=="2" goto ANALYZE
if "%choice%"=="3" goto LOGS
if "%choice%"=="4" goto MONITOR
if "%choice%"=="5" goto STOP
if "%choice%"=="6" goto EXIT
echo.
echo  Invalid choice. Try again.
timeout /t 2 >nul
goto MENU

:SHOW_STATUS
if exist "logs\.shadow_pid" (
    powershell -NoProfile -Command "$pid_ = (Get-Content 'logs\.shadow_pid' -Raw).Trim(); if ($pid_ -match '^\d+$') { $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pid_) -ErrorAction SilentlyContinue; $isBot = $proc -and $proc.Name -match '^node(\.exe)?$' -and ($proc.CommandLine -match 'src[/\\]index\.js'); if ($isBot) { Write-Host ('  Status: BOT IS RUNNING (PID ' + $pid_ + ')') -ForegroundColor Green; exit 0 } }; Write-Host '  Status: Bot not running' -ForegroundColor DarkGray; Remove-Item 'logs\.shadow_pid' -ErrorAction SilentlyContinue"
) else (
    echo   Status: Bot not running
)
exit /b

:SHADOW
cls
echo.
echo  ==========================================================
echo   LAUNCHING SHADOW MODE (BACKGROUND)
echo  ==========================================================
echo.

if not exist "logs" mkdir logs

where node >nul 2>&1
if errorlevel 1 (
    echo  ERROR: Node.js not found in PATH.
    echo  Install Node.js 18+ and reopen this terminal.
    echo.
    pause
    goto MENU
)

if not exist "src\index.js" (
    echo  ERROR: Missing src\index.js in current folder:
    echo         %cd%
    echo.
    pause
    goto MENU
)

if exist "logs\.shadow_pid" (
    powershell -NoProfile -Command "$pid_ = (Get-Content 'logs\.shadow_pid' -Raw).Trim(); if ($pid_ -match '^\d+$') { $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pid_) -ErrorAction SilentlyContinue; $isBot = $proc -and $proc.Name -match '^node(\.exe)?$' -and ($proc.CommandLine -match 'src[/\\]index\.js'); if ($isBot) { Write-Host '  Bot is already running!' -ForegroundColor Yellow; Write-Host '  Stop it first with option [5].' -ForegroundColor Yellow; exit 1 } }; Remove-Item 'logs\.shadow_pid' -ErrorAction SilentlyContinue; exit 0"
    if errorlevel 1 (
        echo.
        pause
        goto MENU
    )
)

set SHADOW_MODE=true
set SHADOW_BANKROLL=1000
set STRATEGY_ENABLED=v1_baseline,v2_aggressive,v3_momentum_confirmed,v4_contrarian_reversion
set STRATEGY_ACTIVE=v1_baseline

echo  SHADOW_MODE     = %SHADOW_MODE%
echo  SHADOW_BANKROLL = %SHADOW_BANKROLL%
echo  STRATEGY_ENABLED= %STRATEGY_ENABLED%
echo  STRATEGY_ACTIVE = %STRATEGY_ACTIVE%
echo.

powershell -NoProfile -Command "$p = Start-Process -FilePath 'node' -ArgumentList 'src/index.js' -RedirectStandardOutput 'logs\shadow_stdout.log' -RedirectStandardError 'logs\shadow_stderr.log' -PassThru -NoNewWindow -WorkingDirectory '%cd%'; [System.IO.File]::WriteAllText('logs\.shadow_pid', $p.Id.ToString()); Write-Host ('  Bot started! PID: ' + $p.Id) -ForegroundColor Green"

echo.
echo  Logs:  logs\shadow_stdout.log
echo  Audit: logs\decision_audit_*.jsonl
echo.
echo  Use [4] Live Monitor to watch it in real-time.
echo  Use [5] Stop Shadow Mode when done.
echo.
pause
goto MENU

:STOP
cls
echo.
echo  ==========================================================
echo   STOPPING SHADOW MODE
echo  ==========================================================
echo.

if not exist "logs\.shadow_pid" (
    echo  No bot process found.
    echo.
    pause
    goto MENU
)

powershell -NoProfile -Command "$pid_ = (Get-Content 'logs\.shadow_pid' -Raw).Trim(); if ($pid_ -notmatch '^\d+$') { Write-Host '  PID file is invalid. Cleaning up stale pid file.' -ForegroundColor Yellow; exit 0 }; $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pid_) -ErrorAction SilentlyContinue; if (-not $proc) { Write-Host ('  Bot was not running (PID ' + $pid_ + ' already gone).') -ForegroundColor Yellow; exit 0 }; $isBot = $proc.Name -match '^node(\.exe)?$' -and ($proc.CommandLine -match 'src[/\\]index\.js'); if (-not $isBot) { Write-Host ('  Refusing to stop PID ' + $pid_ + ' because it is not this bot process.') -ForegroundColor Red; exit 2 }; try { Stop-Process -Id ([int]$pid_) -Force -ErrorAction Stop; Write-Host ('  Bot stopped (PID ' + $pid_ + ').') -ForegroundColor Green; exit 0 } catch { Write-Host ('  Failed to stop PID ' + $pid_ + ': ' + $_.Exception.Message) -ForegroundColor Red; exit 2 }"
if errorlevel 2 (
    echo.
    echo  Stop aborted. Keep logs\.shadow_pid unchanged.
    echo.
    pause
    goto MENU
)
del "logs\.shadow_pid" >nul 2>&1

echo.
pause
goto MENU

:ANALYZE
cls
echo.
echo  ==========================================================
echo   PERFORMANCE ANALYSIS
echo  ==========================================================
echo.

if not exist "logs\decision_audit.jsonl" if not exist "logs\decision_audit_*.jsonl" (
    echo  ERROR: No audit log found at logs\decision_audit.jsonl
    echo  Run Shadow Mode first to collect data.
    echo.
    pause
    goto MENU
)

node scripts/analyze_performance.js

echo.
pause
goto MENU

:LOGS
cls
echo.
echo  ==========================================================
echo   SHADOW MODE LOGS (last 50 lines)
echo  ==========================================================
echo.

if not exist "logs\shadow_stdout.log" (
    echo  ERROR: No log file found at logs\shadow_stdout.log
    echo  Run Shadow Mode first.
    echo.
    pause
    goto MENU
)

powershell -NoProfile -Command "Get-Content 'logs\shadow_stdout.log' -Tail 50"

echo.
echo  ----------------------------------------------------------
echo  Full log: logs\shadow_stdout.log
echo.

if exist "logs\shadow_stderr.log" (
    for %%A in (logs\shadow_stderr.log) do (
        if %%~zA GTR 0 (
            echo  Errors detected in logs\shadow_stderr.log:
            echo.
            powershell -NoProfile -Command "Get-Content 'logs\shadow_stderr.log' -Tail 10"
            echo.
        )
    )
)

pause
goto MENU

:MONITOR
cls
echo.
echo  ==========================================================
echo   LIVE MONITOR - Real-time Trading Dashboard
echo  ==========================================================
echo.

if not exist "logs\decision_audit.jsonl" if not exist "logs\decision_audit_*.jsonl" (
    echo  ERROR: No audit log found at logs\decision_audit.jsonl
    echo  Run Shadow Mode first to collect data.
    echo.
    pause
    goto MENU
)

powershell -ExecutionPolicy Bypass -File scripts\live_monitor.ps1

echo.
pause
goto MENU

:EXIT
cls
echo.

if exist "logs\.shadow_pid" (
    powershell -NoProfile -Command "$pid_ = (Get-Content 'logs\.shadow_pid' -Raw).Trim(); if ($pid_ -match '^\d+$') { $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pid_) -ErrorAction SilentlyContinue; $isBot = $proc -and $proc.Name -match '^node(\.exe)?$' -and ($proc.CommandLine -match 'src[/\\]index\.js'); if ($isBot) { Write-Host ('  WARNING: Bot is still running in background (PID ' + $pid_ + ')!') -ForegroundColor Yellow; Write-Host '  It will keep running after you close this window.' -ForegroundColor Yellow; Write-Host '' } else { Remove-Item 'logs\.shadow_pid' -ErrorAction SilentlyContinue } } else { Remove-Item 'logs\.shadow_pid' -ErrorAction SilentlyContinue }"
)

echo  Goodbye. May the edge be with you.
echo.
timeout /t 2 >nul
exit
