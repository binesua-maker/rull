"""
Главный движок скринера — объединяет все компоненты.
Включает мульти-ТФ анализ (конфлюенция).
"""

import asyncio
import time
from typing import Optional

from binance_client import BinanceClient
from level_detector import LevelDetector
from breakout_detector import BreakoutDetector
from telegram_alert import TelegramAlert


class Screener:
    def __init__(self, settings: Optional[dict] = None):
        s = settings or {}
        self.client = BinanceClient()
        self.level_detector = LevelDetector(
            volume_bins=s.get("volume_bins", 50),
            volume_threshold=s.get("volume_threshold", 1.5),
            wick_ratio=s.get("wick_ratio", 0.6),
            min_touches=s.get("min_touches", 2),
            cluster_pct=s.get("cluster_pct", 0.3),
        )
        self.breakout_detector = BreakoutDetector(
            volume_sma_period=s.get("volume_sma_period", 20),
            volume_multiplier=s.get("volume_multiplier", 1.3),
            return_candles=s.get("return_candles", 3),
            pinbar_wick_ratio=s.get("pinbar_wick_ratio", 0.6),
            level_tolerance_pct=s.get("level_tolerance_pct", 0.15),
        )
        self.telegram = TelegramAlert()
        self.min_volume_usdt = s.get("min_volume_usdt", 5_000_000)

        # Состояние
        self.last_total_scanned = 0
        self.futures_symbols: set[str] = set()
        self._futures_cache_ts: float = 0

        # Кэш
        self._cache: dict[str, dict] = {}
        self._cache_ts: dict[str, float] = {}
        self._previous_signals: dict[str, set[str]] = {}

        # Мульти-ТФ кэш
        self._mtf_cache: list[dict] = []
        self._mtf_cache_ts: float = 0

    async def close(self):
        await self.client.close()

    # ──────────────────────────────────────────────
    #  Получить список фьючерсных пар
    # ──────────────────────────────────────────────
    async def load_futures_symbols(self):
        now = time.time()
        if self.futures_symbols and now - self._futures_cache_ts < 3600:
            return
        try:
            symbols = await self.client.get_futures_symbols()
            self.futures_symbols = set(symbols)
            self._futures_cache_ts = now
            print(f"[INFO] Loaded {len(self.futures_symbols)} futures symbols")
        except Exception as e:
            print(f"[WARN] Failed to load futures symbols: {e}")

    # ──────────────────────────────────────────────
    #  Полный скан одного ТФ
    # ──────────────────────────────────────────────
    async def scan_all(
        self,
        interval: str = "1h",
        max_pairs: int = 100,
        futures_only: bool = False,
    ) -> list[dict]:
        await self.load_futures_symbols()

        symbols_info = await self.client.get_usdt_symbols(self.min_volume_usdt)
        if futures_only and self.futures_symbols:
            symbols_info = [s for s in symbols_info if s["symbol"] in self.futures_symbols]

        symbols = [s["symbol"] for s in symbols_info[:max_pairs]]
        info_map = {s["symbol"]: s for s in symbols_info}

        all_klines = await self.client.get_klines_batch(symbols, interval, 200)
        self.last_total_scanned = len(all_klines)

        results = []
        for sym in symbols:
            candles = all_klines.get(sym, [])
            if len(candles) < 30:
                continue

            levels = self.level_detector.detect_levels(candles)
            signals = self.breakout_detector.detect(candles, levels)

            if not signals:
                continue

            fresh = [s for s in signals if s["candle_idx"] >= len(candles) - 5]
            if not fresh:
                continue

            info = info_map.get(sym, {})
            is_futures = sym in self.futures_symbols

            result = {
                "symbol": sym,
                "interval": interval,
                "price": info.get("price", candles[-1]["close"]),
                "volume_usdt": info.get("volume_usdt", 0),
                "change_pct": info.get("change_pct", 0),
                "signals": fresh,
                "levels": levels[:10],
                "candles": candles[-50:],
                "is_futures": is_futures,
            }
            results.append(result)

        results.sort(
            key=lambda x: max(s["volume_ratio"] for s in x["signals"]),
            reverse=True,
        )

        # Определяем новые сигналы
        current_keys = set()
        for r in results:
            for sig in r["signals"]:
                key = f"{r['symbol']}_{sig['signal']}_{sig['level_price']}"
                current_keys.add(key)

        prev_keys = self._previous_signals.get(interval, set())
        new_keys = current_keys - prev_keys
        self._previous_signals[interval] = current_keys

        for r in results:
            for sig in r["signals"]:
                key = f"{r['symbol']}_{sig['signal']}_{sig['level_price']}"
                sig["is_new"] = key in new_keys

        await self._send_alerts(results, interval)
        return results

    # ──────────────────────────────────────────────
    #  МУЛЬТИ-ТФ АНАЛИЗ (конфлюенция)
    # ──────────────────────────────────────────────
    async def scan_multi_tf(
        self,
        max_pairs: int = 80,
        futures_only: bool = False,
    ) -> list[dict]:
        """
        Сканирует ВСЕ 3 таймфрейма (15m, 1h, 4h) и находит пары,
        где сигналы совпадают на 2+ ТФ.

        Возвращает:
        [{
            'symbol': 'BTCUSDT',
            'price': 68450.0,
            'volume_usdt': ...,
            'change_pct': ...,
            'is_futures': True,
            'confluence_score': 3,       # На скольких ТФ сигнал
            'confluence_direction': 'LONG',  # LONG / SHORT / MIXED
            'timeframes': {
                '15m': { 'signals': [...], 'levels': [...], 'candles': [...] },
                '1h':  { 'signals': [...], 'levels': [...], 'candles': [...] },
                '4h':  { 'signals': [...], 'levels': [...], 'candles': [...] },
            },
            'all_signals': [...],        # Все сигналы со всех ТФ
            'matching_levels': [...],    # Уровни, совпадающие на разных ТФ
        }]
        """
        await self.load_futures_symbols()

        # 1. Получаем список пар
        symbols_info = await self.client.get_usdt_symbols(self.min_volume_usdt)
        if futures_only and self.futures_symbols:
            symbols_info = [s for s in symbols_info if s["symbol"] in self.futures_symbols]

        symbols = [s["symbol"] for s in symbols_info[:max_pairs]]
        info_map = {s["symbol"]: s for s in symbols_info}

        # 2. Получаем свечи для всех ТФ параллельно
        intervals = ["15m", "1h", "4h"]
        all_klines: dict[str, dict[str, list]] = {}  # {interval: {symbol: [candles]}}

        tasks = []
        for interval in intervals:
            tasks.append(self.client.get_klines_batch(symbols, interval, 200))

        klines_results = await asyncio.gather(*tasks)

        for i, interval in enumerate(intervals):
            all_klines[interval] = klines_results[i]

        self.last_total_scanned = len(symbols)

        # 3. Анализируем каждую пару по всем ТФ
        multi_results: dict[str, dict] = {}

        for sym in symbols:
            tf_data = {}
            has_signal_on_tf = []

            for interval in intervals:
                candles = all_klines.get(interval, {}).get(sym, [])
                if len(candles) < 30:
                    continue

                levels = self.level_detector.detect_levels(candles)
                signals = self.breakout_detector.detect(candles, levels)

                # Свежие сигналы (последние 5 свечей)
                fresh = [s for s in signals if s["candle_idx"] >= len(candles) - 5]

                tf_data[interval] = {
                    "signals": fresh,
                    "levels": levels[:10],
                    "candles": candles[-50:],
                    "all_signals_count": len(signals),
                }

                if fresh:
                    has_signal_on_tf.append(interval)

            # Только пары с сигналами на 2+ ТФ
            if len(has_signal_on_tf) >= 2:
                info = info_map.get(sym, {})
                is_futures = sym in self.futures_symbols

                # Определяем направление конфлюенции
                direction = self._determine_confluence_direction(tf_data)

                # Собираем все сигналы
                all_signals = []
                for interval in intervals:
                    for sig in tf_data.get(interval, {}).get("signals", []):
                        sig_copy = dict(sig)
                        sig_copy["timeframe"] = interval
                        all_signals.append(sig_copy)

                # Находим совпадающие уровни между ТФ
                matching_levels = self._find_matching_levels(tf_data)

                # Считаем общий score
                confluence_score = len(has_signal_on_tf)

                # Бонус за совпадение направления
                strength_score = self._calculate_strength(
                    tf_data, confluence_score, direction, matching_levels
                )

                multi_results[sym] = {
                    "symbol": sym,
                    "price": info.get("price", 0),
                    "volume_usdt": info.get("volume_usdt", 0),
                    "change_pct": info.get("change_pct", 0),
                    "is_futures": is_futures,
                    "confluence_score": confluence_score,
                    "confluence_direction": direction,
                    "strength_score": round(strength_score, 1),
                    "active_timeframes": has_signal_on_tf,
                    "timeframes": tf_data,
                    "all_signals": all_signals,
                    "matching_levels": matching_levels,
                }

        # 4. Сортируем по силе конфлюенции
        results = list(multi_results.values())
        results.sort(key=lambda x: (x["confluence_score"], x["strength_score"]), reverse=True)

        # Кэшируем
        self._mtf_cache = results
        self._mtf_cache_ts = time.time()

        print(f"[MTF] Found {len(results)} confluence signals")
        return results

    def _determine_confluence_direction(self, tf_data: dict) -> str:
        """Определяем общее направление по всем ТФ"""
        long_count = 0
        short_count = 0

        for interval, data in tf_data.items():
            for sig in data.get("signals", []):
                s_type = sig.get("signal", "")
                if s_type == "BREAKOUT_UP":
                    long_count += 1
                elif s_type == "BREAKOUT_DOWN":
                    short_count += 1
                elif s_type == "FAKE_PINBAR":
                    details = sig.get("details", "")
                    if "ниже" in details:  # пин-бар снизу = long
                        long_count += 1
                    elif "выше" in details:  # пин-бар сверху = short
                        short_count += 1
                elif s_type == "FAKE_RETURN":
                    details = sig.get("details", "")
                    if "вверх" in details:  # ложный пробой вверх = short
                        short_count += 1
                    elif "вниз" in details:  # ложный пробой вниз = long
                        long_count += 1

        if long_count > 0 and short_count == 0:
            return "LONG"
        elif short_count > 0 and long_count == 0:
            return "SHORT"
        elif long_count > 0 and short_count > 0:
            return "MIXED"
        return "NEUTRAL"

    def _find_matching_levels(self, tf_data: dict, tolerance_pct: float = 0.5) -> list[dict]:
        """Находит уровни, которые совпадают на разных ТФ"""
        all_levels: list[tuple[str, dict]] = []  # (interval, level)

        for interval, data in tf_data.items():
            for lvl in data.get("levels", []):
                all_levels.append((interval, lvl))

        if not all_levels:
            return []

        matching = []
        used = set()

        for i, (tf1, lvl1) in enumerate(all_levels):
            if i in used:
                continue
            cluster = [(tf1, lvl1)]
            used.add(i)

            for j, (tf2, lvl2) in enumerate(all_levels):
                if j in used or tf1 == tf2:
                    continue
                # Проверяем близость уровней
                price_diff = abs(lvl1["price"] - lvl2["price"])
                avg_price = (lvl1["price"] + lvl2["price"]) / 2
                if avg_price > 0 and (price_diff / avg_price * 100) <= tolerance_pct:
                    cluster.append((tf2, lvl2))
                    used.add(j)

            if len(cluster) >= 2:
                # Уровень подтверждён на нескольких ТФ
                prices = [lvl["price"] for _, lvl in cluster]
                tfs = list(set(tf for tf, _ in cluster))
                avg_price = sum(prices) / len(prices)
                total_touches = sum(lvl.get("touches", 0) for _, lvl in cluster)
                types = list(set(lvl["type"] for _, lvl in cluster))

                matching.append({
                    "price": round(avg_price, 8),
                    "timeframes": tfs,
                    "tf_count": len(tfs),
                    "touches": total_touches,
                    "types": types,
                    "strength": sum(lvl["strength"] for _, lvl in cluster),
                })

        matching.sort(key=lambda x: (x["tf_count"], x["strength"]), reverse=True)
        return matching

    def _calculate_strength(
        self,
        tf_data: dict,
        confluence_score: int,
        direction: str,
        matching_levels: list[dict],
    ) -> float:
        """Рассчитывает общую силу сигнала"""
        score = float(confluence_score) * 10  # Базовый score

        # Бонус за однонаправленность
        if direction in ("LONG", "SHORT"):
            score += 15
        elif direction == "MIXED":
            score -= 5

        # Бонус за совпадающие уровни
        score += len(matching_levels) * 5

        # Бонус за объём сигналов
        for interval, data in tf_data.items():
            for sig in data.get("signals", []):
                vol_ratio = sig.get("volume_ratio", 0)
                if vol_ratio >= 3:
                    score += 5
                elif vol_ratio >= 2:
                    score += 3
                elif vol_ratio >= 1.5:
                    score += 1

        # Бонус за старшие ТФ
        if tf_data.get("4h", {}).get("signals"):
            score += 10
        if tf_data.get("1h", {}).get("signals"):
            score += 5

        return score

    # ──────────────────────────────────────────────
    #  Скан одной пары по всем ТФ
    # ──────────────────────────────────────────────
    async def scan_symbol(self, symbol: str) -> dict:
        intervals = ["15m", "1h", "4h"]
        result = {"symbol": symbol, "timeframes": {}}

        for interval in intervals:
            candles = await self.client.get_klines(symbol, interval, 200)
            levels = self.level_detector.detect_levels(candles)
            signals = self.breakout_detector.detect(candles, levels)

            result["timeframes"][interval] = {
                "candles": candles[-100:],
                "levels": levels,
                "signals": signals,
            }

        return result

    # ──────────────────────────────────────────────
    #  Алерты
    # ──────────────────────────────────────────────
    async def _send_alerts(self, results: list[dict], interval: str):
        for r in results:
            for sig in r["signals"]:
                if not sig.get("is_new"):
                    continue
                cache_key = f"{r['symbol']}_{interval}_{sig['signal']}_{sig['level_price']}"
                now = time.time()
                if cache_key in self._cache_ts:
                    if now - self._cache_ts[cache_key] < 1800:
                        continue
                self._cache_ts[cache_key] = now
                msg = self.telegram.format_signal(r["symbol"], sig, interval)
                await self.telegram.send(msg)

    def update_settings(self, settings: dict):
        if "volume_multiplier" in settings:
            self.breakout_detector.volume_multiplier = settings["volume_multiplier"]
        if "return_candles" in settings:
            self.breakout_detector.return_candles = settings["return_candles"]
        if "pinbar_wick_ratio" in settings:
            self.breakout_detector.pinbar_wick_ratio = settings["pinbar_wick_ratio"]
        if "min_touches" in settings:
            self.level_detector.min_touches = settings["min_touches"]
        if "wick_ratio" in settings:
            self.level_detector.wick_ratio = settings["wick_ratio"]
        if "min_volume_usdt" in settings:
            self.min_volume_usdt = settings["min_volume_usdt"]