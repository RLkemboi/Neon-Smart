"""
Web Audio Server - FastAPI Backend
===================================
Handles multiple concurrent WebSocket sessions for the audio-reactive
lighting system. Receives feature data from browsers and manages
broadcasts, rooms, and session state.

Run with: uvicorn web_server:app --host 0.0.0.0 --port 8000 --reload
"""

import json
import time
import uuid
from typing import Dict, Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from fastapi.responses import HTMLResponse

app = FastAPI(title="Audio Reactive Lighting Server")

# Serve frontend files from /static
app.mount("/static", StaticFiles(directory="static"), name="static")


# ===================================================================
#  Session / Connection Manager
# ===================================================================

class SessionManager:
    """
    Manages all active WebSocket connections.
    Supports per-client sessions and room-based broadcasting.
    """

    def __init__(self):
        # client_id -> WebSocket
        self.connections: Dict[str, WebSocket] = {}
        # room_name -> set of client_ids
        self.rooms: Dict[str, Set[str]] = {}
        # Track last feature per client for dashboards
        self.last_features: Dict[str, dict] = {}

    async def connect(self, websocket: WebSocket, client_id: str) -> None:
        """Accept a new WebSocket connection."""
        await websocket.accept()
        self.connections[client_id] = websocket
        print(f"[+] Client connected: {client_id} | Total: {len(self.connections)}")

    def disconnect(self, client_id: str) -> None:
        """Clean up a disconnected client."""
        self.connections.pop(client_id, None)
        self.last_features.pop(client_id, None)
        for room in self.rooms.values():
            room.discard(client_id)
        print(f"[-] Client disconnected: {client_id} | Total: {len(self.connections)}")

    async def send_to(self, client_id: str, message: dict) -> bool:
        """Send a message to a specific client."""
        ws = self.connections.get(client_id)
        if ws is None:
            return False
        try:
            await ws.send_json(message)
            return True
        except Exception:
            return False

    async def broadcast(self, message: dict, exclude: str | None = None) -> None:
        """Broadcast a message to all connected clients."""
        dead_clients = []
        for client_id, ws in self.connections.items():
            if client_id == exclude:
                continue
            try:
                await ws.send_json(message)
            except Exception:
                dead_clients.append(client_id)

        for cid in dead_clients:
            self.disconnect(cid)

    async def broadcast_to_room(self, room: str, message: dict) -> None:
        """Broadcast to all clients in a specific room."""
        if room not in self.rooms:
            return
        dead_clients = []
        for client_id in self.rooms[room]:
            ws = self.connections.get(client_id)
            if ws is None:
                dead_clients.append(client_id)
                continue
            try:
                await ws.send_json(message)
            except Exception:
                dead_clients.append(client_id)

        for cid in dead_clients:
            self.rooms[room].discard(cid)
            self.disconnect(cid)

    def join_room(self, client_id: str, room: str) -> None:
        """Add a client to a room."""
        self.rooms.setdefault(room, set()).add(client_id)

    def leave_room(self, client_id: str, room: str) -> None:
        """Remove a client from a room."""
        if room in self.rooms:
            self.rooms[room].discard(client_id)

    def get_stats(self) -> dict:
        """Return server stats."""
        return {
            "active_connections": len(self.connections),
            "active_rooms": len(self.rooms),
            "room_sizes": {r: len(m) for r, m in self.rooms.items()},
        }


manager = SessionManager()


# ===================================================================
#  HTTP Routes
# ===================================================================

@app.get("/")
async def root():
    """Serve the main application page."""
    with open("static/index.html", encoding="utf-8") as f:
        return HTMLResponse(content=f.read())


@app.get("/simulator")
async def simulator():
    """Serve the light simulator page."""
    with open("static/simulator.html", encoding="utf-8") as f:
        return HTMLResponse(content=f.read())


@app.get("/graphs")
async def graphs():
    """Serve the live frequency graphs page."""
    with open("static/graphs.html", encoding="utf-8") as f:
        return HTMLResponse(content=f.read())


@app.get("/api/stats")
async def stats():
    """Get current server statistics."""
    return manager.get_stats()


# ===================================================================
#  WebSocket Endpoint
# ===================================================================

@app.websocket("/ws/{client_id}")
async def websocket_endpoint(websocket: WebSocket, client_id: str):
    """
    Main WebSocket handler for real-time feature streaming.
    
    Expected incoming messages (JSON):
        {"type": "features", "energy": 0.05, "bass": 0.3, "onset": 0.1, "beat": true}
        {"type": "join_room", "room": "main-stage"}
        {"type": "leave_room", "room": "main-stage"}
    
    Outgoing messages (JSON):
        {"type": "ack", "active_sessions": 5}
        {"type": "global_beat", "client_id": "...", "timestamp": ...}
        {"type": "room_event", "room": "...", "data": ...}
    """
    await manager.connect(websocket, client_id)

    try:
        while True:
            data = await websocket.receive_json()
            msg_type = data.get("type", "unknown")

            # ------------------------------------------------------------------
            #  Feature Stream
            # ------------------------------------------------------------------
            if msg_type == "features":
                features = {
                    "client_id": client_id,
                    "server_time": time.time(),
                    "energy": data.get("energy", 0.0),
                    "bass": data.get("bass", 0.0),
                    "onset": data.get("onset", 0.0),
                    "beat": data.get("beat", False),
                    "bands": data.get("bands", {}),
                    "band_events": data.get("band_events", []),
                    "silent": data.get("silent", False),
                }
                manager.last_features[client_id] = features

                # Acknowledge receipt with current session count
                await manager.send_to(client_id, {
                    "type": "ack",
                    "active_sessions": len(manager.connections),
                })

                # Broadcast features to all connected simulators / listeners
                broadcast_msg = {
                    "type": "features_broadcast",
                    "client_id": client_id,
                    "features": features,
                }
                await manager.broadcast(broadcast_msg, exclude=client_id)
                # Debug: log broadcast
                if features.get("beat") or features.get("band_events"):
                    print(f"[Broadcast] From {client_id}: bands={features.get('bands', {})}, events={features.get('band_events', [])}")

                # If this client detected a beat, broadcast it globally
                if features["beat"]:
                    await manager.broadcast({
                        "type": "global_beat",
                        "client_id": client_id,
                        "timestamp": time.time(),
                    }, exclude=client_id)

            # ------------------------------------------------------------------
            #  Room Management
            # ------------------------------------------------------------------
            elif msg_type == "join_room":
                room = data.get("room", "default")
                manager.join_room(client_id, room)
                await manager.send_to(client_id, {
                    "type": "room_joined",
                    "room": room,
                })

            elif msg_type == "leave_room":
                room = data.get("room", "default")
                manager.leave_room(client_id, room)
                await manager.send_to(client_id, {
                    "type": "room_left",
                    "room": room,
                })

            elif msg_type == "ping":
                await manager.send_to(client_id, {"type": "pong"})

    except WebSocketDisconnect:
        manager.disconnect(client_id)
    except Exception as e:
        print(f"[!] Error with client {client_id}: {e}")
        manager.disconnect(client_id)
