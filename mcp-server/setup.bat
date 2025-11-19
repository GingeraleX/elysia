@echo off
REM Quick setup script for Weaviate Inspector MCP Server

echo ============================================
echo Weaviate Inspector MCP Server Setup
echo ============================================
echo.

REM Check Python installation
python --version >nul 2>&1
if errorlevel 1 (
    echo ERROR: Python is not installed or not in PATH
    echo Please install Python 3.8+ from https://python.org
    pause
    exit /b 1
)

echo [1/3] Installing dependencies...
pip install -r requirements.txt
if errorlevel 1 (
    echo ERROR: Failed to install dependencies
    pause
    exit /b 1
)

echo.
echo [2/3] Creating .env file...
if not exist .env (
    echo WEAVIATE_URL=http://localhost:8080 > .env
    echo WEAVIATE_API_KEY= >> .env
    echo MCP_PORT=3001 >> .env
    echo Created .env file with defaults
) else (
    echo .env file already exists, skipping
)

echo.
echo [3/3] Testing server startup...
echo Starting MCP server for 5 seconds...
timeout /t 2 /nobreak >nul
start /B python weaviate-inspector.py
timeout /t 5 /nobreak >nul

REM Test if server is running
curl -s http://localhost:3001/ >nul 2>&1
if errorlevel 1 (
    echo WARNING: Server may not have started properly
    echo Please run manually: python weaviate-inspector.py
) else (
    echo SUCCESS: MCP server is running!
    echo.
    echo Test it: curl http://localhost:3001/classes
)

echo.
echo ============================================
echo Setup Complete!
echo ============================================
echo.
echo Next steps:
echo 1. Ensure Weaviate is running on http://localhost:8080
echo 2. Configure Cursor settings (see README.md)
echo 3. Use @db in Cursor chat to query database
echo.
echo To start the server:
echo   python weaviate-inspector.py
echo.
pause

