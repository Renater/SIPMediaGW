"""slideBridge.py — WebSocket to MJPEG bridge

Lightweight bridge: receive binary frames over WebSocket and
serve them as an MJPEG multipart stream. When no fresh frame has
arrived (e.g. during the IVR, before the meeting starts), serves a
pre-rendered logo fallback instead of nothing.
"""

import asyncio
import os
import time
from aiohttp import web, WSMsgType

from mirrorStream import parseIntEnv

BOUNDARY = "frame"
lastFrame = None
lastFrameAt = 0.0  # monotonic ts of the last WS binary frame (0.0 = never)

SERVE_FPS = max(1, parseIntEnv("MJPEG_FPS", 25))
STALE_S = float(os.getenv("SLIDE_STALE_S", "3"))

logoFrame = None
try:
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                           "../browsing/assets/logo_slide.jpeg"), "rb") as f:
        logoFrame = f.read()
except FileNotFoundError as e:
    print("WARNING: logo fallback not found at %s (serving blank until first frame)"
          % e.filename, flush=True)


def serveFrame(last, lastAt, logo, now, staleS):
    """Return the frame to serve: the last WS frame while fresh
    (now - lastAt < staleS), else the logo fallback (may be None)."""
    if last is not None and now - lastAt < staleS:
        return last
    return logo


async def wsHandler(request):
    """Handle incoming WebSocket connections and store last frame."""
    global lastFrame, lastFrameAt
    wsConnection = web.WebSocketResponse()
    await wsConnection.prepare(request)
    print("browser connected", flush=True)

    async for msg in wsConnection:
        if msg.type == WSMsgType.BINARY:
            lastFrame = msg.data
            lastFrameAt = time.monotonic()
        elif msg.type == WSMsgType.ERROR:
            print(f"ws error: {wsConnection.exception()}", flush=True)

    print("browser disconnected", flush=True)
    return wsConnection

async def mjpegHandler(request):
    """Stream the latest frame as an MJPEG multipart response."""
    streamResponse = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": f"multipart/x-mixed-replace; boundary={BOUNDARY}",
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
        },
    )
    await streamResponse.prepare(request)

    try:
        while True:
            frame = serveFrame(lastFrame, lastFrameAt, logoFrame,
                               time.monotonic(), STALE_S)
            if frame is not None:
                partHeader = (
                    f"--{BOUNDARY}\r\n"
                    f"Content-Type: image/jpeg\r\n"
                    f"Content-Length: {len(frame)}\r\n\r\n"
                ).encode()
                await streamResponse.write(partHeader)
                await streamResponse.write(frame)
                await streamResponse.write(b"\r\n")
            await asyncio.sleep(1.0 / SERVE_FPS)
    except (ConnectionResetError, asyncio.CancelledError):
        pass

    return streamResponse


async def setlogoHandler(request):
    """Replace the idle logo frame from the request body (JPEG bytes)."""
    data = await request.read()
    if not data:
        return web.Response(status=400)
    global logoFrame
    logoFrame = data
    return web.Response(status=204)


app = web.Application()
app.router.add_get("/ws", wsHandler)
app.router.add_get("/", mjpegHandler)
app.router.add_post("/setlogo", setlogoHandler)

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=8080)
