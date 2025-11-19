#!/bin/bash
# Quick setup script for Weaviate Inspector MCP Server

echo "============================================"
echo "Weaviate Inspector MCP Server Setup"
echo "============================================"
echo ""

# Check Python installation
if ! command -v python3 &> /dev/null; then
    echo "ERROR: Python 3 is not installed"
    echo "Please install Python 3.8+ from https://python.org"
    exit 1
fi

echo "[1/3] Installing dependencies..."
pip3 install -r requirements.txt
if [ $? -ne 0 ]; then
    echo "ERROR: Failed to install dependencies"
    exit 1
fi

echo ""
echo "[2/3] Creating .env file..."
if [ ! -f .env ]; then
    cat > .env << EOF
WEAVIATE_URL=http://localhost:8080
WEAVIATE_API_KEY=
MCP_PORT=3001
EOF
    echo "Created .env file with defaults"
else
    echo ".env file already exists, skipping"
fi

echo ""
echo "[3/3] Testing server startup..."
echo "Starting MCP server for 5 seconds..."
python3 weaviate-inspector.py &
SERVER_PID=$!
sleep 5

# Test if server is running
curl -s http://localhost:3001/ > /dev/null 2>&1
if [ $? -eq 0 ]; then
    echo "SUCCESS: MCP server is running!"
    echo ""
    echo "Test it: curl http://localhost:3001/classes"
    kill $SERVER_PID 2> /dev/null
else
    echo "WARNING: Server may not have started properly"
    echo "Please run manually: python3 weaviate-inspector.py"
fi

echo ""
echo "============================================"
echo "Setup Complete!"
echo "============================================"
echo ""
echo "Next steps:"
echo "1. Ensure Weaviate is running on http://localhost:8080"
echo "2. Configure Cursor settings (see README.md)"
echo "3. Use @db in Cursor chat to query database"
echo ""
echo "To start the server:"
echo "  python3 weaviate-inspector.py"
echo ""

