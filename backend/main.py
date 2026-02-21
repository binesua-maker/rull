"""
FastAPI сервер — REST API + WebSocket.
Включає мульти-ТФ конфлюенцію.
"""

import asyncio
import json
import time
from pathlib import Path
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel

from screener import Screener


# ──────────────────────────────────────────────
#  Paths
# ──────────────────────────────────────────────
BACKEND_DIR = Path(__file__).parent.resolve()
FRONTEND_DIR = (BACKEND_DIR / ".." / "frontend").resolve()

print(f"[INFO] Backend dir:  {BACKEND_DIR}")
print(f"[INFO] Frontend dir: {FRONTEND_DIR}")
print(f"[INFO] Frontend exists: {FRONTEND_DIR.exists()}")
if FRONTEND_DIR.exists():
    print(f"[INFO] Frontend files: {list(FRONTEND_DIR.iterdir())}")


# ──────────────────────────────────────────────
#  Глобальне состояние
# ──────────────────────────────────────────────
screener: Optional[Screener] = None
connected_clients: list[WebSocket] = []
scan_task: Optional[asyncio.Task] = None
price_task: Optional[asyncio.Task] = None
confluence_task: Optional[asyncio.Task] = None
latest_results: dict[str, list[dict]] = {}
latest_confluence: list[dict] = []
latest_prices: dict[str, float] = {}


# ──────────────────────────────────────────────
#  Serialize helpers
# ──────────────────────────────────────────────
def serialize_results(results: list[dict]) -> list[dict]:
    serialized = []
    for r in results:
        serialized.append({
            "symbol": r["symbol"],
            "interval": r.get("interval", ""),
            "price": r["price"],
            "volume_usdt": r["volume_usdt"],
            "change_pct": r["change_pct"],
            "signals": r.get("signals", []),
            "levels": r.get("levels", []),
            "candles": r.get("candles", []),
            "is_futures": r.get("is_futures", False),
        })
    return serialized


def serialize_confluence(results: list[dict]) -> list[dict]:
    serialized = []
    for r in results:
        tf_data = {}
        for tf, data in r.get("timeframes", {}).items():
            tf_data[tf] = {
                "signals": data.get("signals", []),
                "levels": data.get("levels", []),
                "candles": data.get("candles", [])[-50:],
            }
        serialized.append({
            "symbol": r["symbol"],
            "price": r["price"],
            "volume_usdt": r["volume_usdt"],
            "change_pct": r["change_pct"],
            "is_futures": r.get("is_futures", False),
            "confluence_score": r["confluence_score"],
            "confluence_direction": r["confluence_direction"],
            "strength_score": r["strength_score"],
            "active_timeframes": r["active_timeframes"],
            "timeframes": tf_data,
            "all_signals": r["all_signals"],
            "matching_levels": r["matching_levels"],
        })
    return serialized


# ──────────────────────────────────────────────
#  Broadcast
# ──────────────────────────────────────────────
async def broadcast(message: str):
    disconnected = []
    for ws in connected_clients:
        try:
            await ws.send_text(message)
        except Exception:
            disconnected.append(ws)
    for ws in disconnected:
        if ws in connected_clients:
            connected_clients.remove(ws)


# ──────────────────────────────────────────────
#  Background tasks
# ──────────────────────────────────────────────
async def periodic_scan():
    intervals = ["15m", "1h", "4h"]
    while True:
        for interval in intervals:
            try:
                print(f"[SCAN] Starting scan for {interval}...")
                results = await screener.scan_all(interval=interval, max_pairs=80)
                latest_results[interval] = results

                new_count = sum(
                    1 for r in results for s in r["signals"] if s.get("is_new")
                )
                print(f"[SCAN] {interval}: {len(results)} signals ({new_count} new) from {screener.last_total_scanned} pairs")

                message = json.dumps({
                    "type": "scan_update",
                    "interval": interval,
                    "data": serialize_results(results),
                    "count": len(results),
                    "total_scanned": screener.last_total_scanned,
                    "new_signals": new_count,
                })
                await broadcast(message)

            except Exception as e:
                print(f"[SCAN ERROR] {interval}: {e}")
                import traceback
                traceback.print_exc()

        await asyncio.sleep(60)


async def periodic_confluence():
    """Мульти-ТФ скан кожні 90 секунд"""
    global latest_confluence
    await asyncio.sleep(15)

    while True:
        try:
            print("[MTF] Starting multi-timeframe confluence scan...")
            results = await screener.scan_multi_tf(max_pairs=80)
            latest_confluence = results

            message = json.dumps({
                "type": "confluence_update",
                "data": serialize_confluence(results),
                "count": len(results),
                "total_scanned": screener.last_total_scanned,
            })
            await broadcast(message)

            print(f"[MTF] Found {len(results)} confluence signals")

        except Exception as e:
            print(f"[MTF ERROR] {e}")
            import traceback
            traceback.print_exc()

        await asyncio.sleep(90)


async def periodic_price_update():
    while True:
        try:
            active_symbols = set()
            for interval_results in latest_results.values():
                for r in interval_results:
                    active_symbols.add(r["symbol"])
            for r in latest_confluence:
                active_symbols.add(r["symbol"])

            if active_symbols:
                prices = await screener.client.get_prices_batch()
                price_updates = {}
                for sym in active_symbols:
                    if sym in prices:
                        price_updates[sym] = prices[sym]

                if price_updates:
                    latest_prices.update(price_updates)
                    message = json.dumps({
                        "type": "price_update",
                        "prices": price_updates,
                    })
                    await broadcast(message)

        except Exception as e:
            print(f"[PRICE ERROR] {e}")

        await asyncio.sleep(10)


# ──────────────────────────────────────────────
#  Lifespan
# ──────────────────────────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    global screener, scan_task, price_task, confluence_task
    screener = Screener()
    scan_task = asyncio.create_task(periodic_scan())
    price_task = asyncio.create_task(periodic_price_update())
    confluence_task = asyncio.create_task(periodic_confluence())
    print("🚀 Screener started — open http://localhost:8000")
    yield
    scan_task.cancel()
    price_task.cancel()
    confluence_task.cancel()
    await screener.close()
    print("🛑 Screener stopped")


# ──────────────────────────────────────────────
#  App
# ──────────────────────────────────────────────
app = FastAPI(title="Crypto Breakout Screener", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ──────────────────────────────────────────────
#  REST Endpoints
# ──────────────────────────────────────────────
@app.get("/api/scan")
async def get_scan(
    interval: str = Query("1h"),
    futures_only: bool = Query(False),
):
    if interval not in ("15m", "1h", "4h"):
        interval = "1h"
    results = latest_results.get(interval, [])
    if futures_only:
        results = [r for r in results if r.get("is_futures")]
    return {
        "interval": interval,
        "count": len(results),
        "data": serialize_results(results),
        "total_scanned": getattr(screener, "last_total_scanned", 0),
    }


@app.get("/api/confluence")
async def get_confluence(futures_only: bool = Query(False)):
    results = latest_confluence
    if futures_only:
        results = [r for r in results if r.get("is_futures")]
    return {
        "count": len(results),
        "data": serialize_confluence(results),
        "total_scanned": getattr(screener, "last_total_scanned", 0),
    }


@app.get("/api/symbol/{symbol}")
async def get_symbol(symbol: str):
    result = await screener.scan_symbol(symbol.upper())
    return result


class SettingsUpdate(BaseModel):
    volume_multiplier: Optional[float] = None
    return_candles: Optional[int] = None
    pinbar_wick_ratio: Optional[float] = None
    min_touches: Optional[int] = None
    wick_ratio: Optional[float] = None
    min_volume_usdt: Optional[float] = None


@app.post("/api/settings")
async def update_settings(settings: SettingsUpdate):
    screener.update_settings(settings.model_dump(exclude_none=True))
    return {"status": "ok", "message": "Settings updated"}


@app.get("/api/settings")
async def get_settings():
    return {
        "volume_multiplier": screener.breakout_detector.volume_multiplier,
        "return_candles": screener.breakout_detector.return_candles,
        "pinbar_wick_ratio": screener.breakout_detector.pinbar_wick_ratio,
        "min_touches": screener.level_detector.min_touches,
        "wick_ratio": screener.level_detector.wick_ratio,
        "min_volume_usdt": screener.min_volume_usdt,
        "volume_sma_period": screener.breakout_detector.volume_sma_period,
        "level_tolerance_pct": screener.breakout_detector.level_tolerance_pct,
    }


# ──────────────────────────────────────────────
#  WebSocket
# ──────────────────────────────────────────────
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    global latest_confluence

    await ws.accept()
    connected_clients.append(ws)
    print(f"[WS] Client connected. Total: {len(connected_clients)}")

    try:
        # Відправляємо поточні дані
        for interval, results in latest_results.items():
            await ws.send_text(json.dumps({
                "type": "scan_update",
                "interval": interval,
                "data": serialize_results(results),
                "count": len(results),
                "total_scanned": getattr(screener, "last_total_scanned", 0),
                "new_signals": 0,
            }))

        # Відправляємо конфлюенцію
        if latest_confluence:
            await ws.send_text(json.dumps({
                "type": "confluence_update",
                "data": serialize_confluence(latest_confluence),
                "count": len(latest_confluence),
                "total_scanned": getattr(screener, "last_total_scanned", 0),
            }))

        while True:
            data = await ws.receive_text()
            msg = json.loads(data)

            if msg.get("type") == "force_scan":
                interval = msg.get("interval", "1h")
                futures_only = msg.get("futures_only", False)

                if interval == "multi":
                    results = await screener.scan_multi_tf(futures_only=futures_only)
                    latest_confluence = results
                    await ws.send_text(json.dumps({
                        "type": "confluence_update",
                        "data": serialize_confluence(results),
                        "count": len(results),
                        "total_scanned": screener.last_total_scanned,
                    }))
                else:
                    results = await screener.scan_all(interval=interval, futures_only=futures_only)
                    latest_results[interval] = results
                    new_count = sum(
                        1 for r in results for s in r["signals"] if s.get("is_new")
                    )
                    await ws.send_text(json.dumps({
                        "type": "scan_update",
                        "interval": interval,
                        "data": serialize_results(results),
                        "count": len(results),
                        "total_scanned": screener.last_total_scanned,
                        "new_signals": new_count,
                    }))

    except WebSocketDisconnect:
        if ws in connected_clients:
            connected_clients.remove(ws)
        print(f"[WS] Client disconnected. Total: {len(connected_clients)}")
    except Exception as e:
        if ws in connected_clients:
            connected_clients.remove(ws)
        print(f"[WS] Error: {e}")


# ──────────────────────────────────────────────
#  Serve frontend
# ──────────────────────────────────────────────
@app.get("/style.css")
async def serve_css():
    p = FRONTEND_DIR / "style.css"
    if p.exists():
        return FileResponse(str(p), media_type="text/css")
    return HTMLResponse("", status_code=404)


@app.get("/app.js")
async def serve_js():
    p = FRONTEND_DIR / "app.js"
    if p.exists():
        return FileResponse(str(p), media_type="application/javascript")
    return HTMLResponse("", status_code=404)


@app.get("/")
async def serve_index():
    p = FRONTEND_DIR / "index.html"
    if p.exists():
        return FileResponse(str(p), media_type="text/html")
    return HTMLResponse("<h1>Frontend not found</h1>", status_code=404)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)