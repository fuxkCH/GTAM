@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "builder=py -3"
%builder% -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>&1
if errorlevel 1 (
    set "builder=python"
    python -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>&1
    if errorlevel 1 (
        echo GTAM requires Python 3.11+ on PATH ^(py or python^).
        pause
        exit /b 1
    )
)
%builder% -X utf8 "%~dp0build-installer.py" --release
set "result=%errorlevel%"
if not "%result%"=="0" echo GTAM installer build failed.
pause
exit /b %result%
