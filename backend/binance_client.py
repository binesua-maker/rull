"""
Коннектор к Binance API — получение свечей, тикеров, объёмов и фьючерсных пар.
Улучшения:
  - Загрузка списка фьючерсных пар
  - WebSocket стрим для реалтайм свечей
  - Улучшенное кэширование
"""

import asyncio
import json
import httpx
import time
from typing import Optional


BASE_URL = "https://api.binance.com"
FUTURES_URL = "https://fapi.binance.com"


class BinanceClient:
    def __init__(self):
        self.client = httpx.AsyncClient(timeout=30.0)
        self._symbols_cache: list[dict] = []
        self._cache_ts: float = 0
        self._ws_connections: dict = {}

    async def close(self):
        await self.client.aclose()

    # ──────────────────────────────────────────────
    #  Получить все USDT-пары с объёмом > min_volume
    # ──────────────────────────────────────────────
    async def get_usdt_symbols(self, min_volume_usdt: float = 5_000_000) -> list[dict]:
        """Возвращает список {'symbol': 'BTCUSDT', 'volume_usdt': 123456789.0}"""
        now = time.time()
        if self._symbols_cache and now - self._cache_ts < 300:
            return [s for s in self._symbols_cache if s["volume_usdt"] >= min_volume_usdt]

        url = f"{BASE_URL}/api/v3/ticker/24hr"
        resp = await self.client.get(url)
        resp.raise_for_status()
        data = resp.json()

        symbols = []
        for t in data:
            s = t["symbol"]
            if not s.endswith("USDT"):
                continue
            vol = float(t.get("quoteVolume", 0))
            symbols.append({
                "symbol": s,
                "volume_usdt": vol,
                "price": float(t.get("lastPrice", 0)),
                "change_pct": float(t.get("priceChangePercent", 0)),
            })

        symbols.sort(key=lambda x: x["volume_usdt"], reverse=True)
        self._symbols_cache = symbols
        self._cache_ts = now
        return [s for s in symbols if s["volume_usdt"] >= min_volume_usdt]

    # ──────────────────────────────────────────────
    #  Получить список фьючерсных пар
    # ──────────────────────────────────────────────
    async def get_futures_symbols(self) -> list[str]:
        """Возвращает список символов доступных на Binance Futures USDT-M"""
        url = f"{FUTURES_URL}/fapi/v1/exchangeInfo"
        try:
            resp = await self.client.get(url)
            resp.raise_for_status()
            data = resp.json()
            symbols = []
            for s in data.get("symbols", []):
                if s.get("contractType") == "PERPETUAL" and s.get("status") == "TRADING":
                    if s["symbol"].endswith("USDT"):
                        symbols.append(s["symbol"])
            return symbols
        except Exception as e:
            print(f"[WARN] Futures symbols fetch error: {e}")
            return []

    # ──────────────────────────────────────────────
    #  Получить свечи (klines)
    # ──────────────────────────────────────────────
    async def get_klines(
        self,
        symbol: str,
        interval: str = "1h",
        limit: int = 200,
    ) -> list[dict]:
        """
        Возвращает список свечей:
        {open, high, low, close, volume, close_time, quote_volume}
        """
        url = f"{BASE_URL}/api/v3/klines"
        params = {"symbol": symbol, "interval": interval, "limit": limit}
        resp = await self.client.get(url, params=params)
        resp.raise_for_status()
        raw = resp.json()

        candles = []
        for k in raw:
            candles.append({
                "open_time": int(k[0]),
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
                "close_time": int(k[6]),
                "quote_volume": float(k[7]),
            })
        return candles

    # ──────────────────────────────────────────────
    #  Получить свечи для нескольких пар параллельно
    # ──────────────────────────────────────────────
    async def get_klines_batch(
        self,
        symbols: list[str],
        interval: str = "1h",
        limit: int = 200,
        max_concurrent: int = 10,
    ) -> dict[str, list[dict]]:
        """Возвращает {symbol: [candles]}"""
        semaphore = asyncio.Semaphore(max_concurrent)
        results: dict[str, list[dict]] = {}

        async def fetch_one(sym: str):
            async with semaphore:
                try:
                    klines = await self.get_klines(sym, interval, limit)
                    results[sym] = klines
                except Exception as e:
                    print(f"[WARN] {sym} klines error: {e}")

        await asyncio.gather(*[fetch_one(s) for s in symbols])
        return results

    # ──────────────────────────────────────────────
    #  Получить текущую цену (для реалтайм обновлений)
    # ──────────────────────────────────────────────
    async def get_price(self, symbol: str) -> float:
        """Текущая цена пары"""
        url = f"{BASE_URL}/api/v3/ticker/price"
        resp = await self.client.get(url, params={"symbol": symbol})
        resp.raise_for_status()
        return float(resp.json()["price"])

    async def get_prices_batch(self) -> dict[str, float]:
        """Все текущие цены"""
        url = f"{BASE_URL}/api/v3/ticker/price"
        resp = await self.client.get(url)
        resp.raise_for_status()
        return {t["symbol"]: float(t["price"]) for t in resp.json()}