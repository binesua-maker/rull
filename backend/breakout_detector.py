"""
Детектор пробоев и ложных пробоев.

Сигналы:
  - BREAKOUT_UP    — истинный пробой вверх
  - BREAKOUT_DOWN  — истинный пробой вниз
  - FAKE_RETURN    — ложный пробой (вернулся за N свечей)
  - FAKE_PINBAR    — ложный пробой (пин-бар за уровнем)
"""

from enum import Enum
from typing import Optional


class SignalType(str, Enum):
    BREAKOUT_UP = "BREAKOUT_UP"
    BREAKOUT_DOWN = "BREAKOUT_DOWN"
    FAKE_RETURN = "FAKE_RETURN"
    FAKE_PINBAR = "FAKE_PINBAR"


class BreakoutDetector:
    def __init__(
        self,
        volume_sma_period: int = 20,
        volume_multiplier: float = 1.3,
        return_candles: int = 3,
        pinbar_wick_ratio: float = 0.6,
        level_tolerance_pct: float = 0.15,
    ):
        """
        volume_sma_period:    период SMA для объёма
        volume_multiplier:    объём должен быть > SMA * multiplier
        return_candles:       N свечей для определения ложного пробоя (возврат)
        pinbar_wick_ratio:    минимальная доля хвоста для пин-бара
        level_tolerance_pct:  допуск для определения «рядом с уровнем» (%)
        """
        self.volume_sma_period = volume_sma_period
        self.volume_multiplier = volume_multiplier
        self.return_candles = return_candles
        self.pinbar_wick_ratio = pinbar_wick_ratio
        self.level_tolerance_pct = level_tolerance_pct

    def detect(
        self,
        candles: list[dict],
        levels: list[dict],
    ) -> list[dict]:
        """
        Возвращает список сигналов:
        [{
            'signal': SignalType,
            'level_price': float,
            'candle_idx': int,
            'close': float,
            'volume_ratio': float,
            'details': str,
        }]
        """
        if len(candles) < self.volume_sma_period + 5:
            return []

        signals = []

        # Считаем SMA объёма
        volumes = [c["volume"] for c in candles]

        for level in levels:
            lp = level["price"]
            lvl_signals = self._check_level(candles, volumes, lp)
            signals.extend(lvl_signals)

        # Убираем дубликаты — оставляем самый свежий сигнал на уровень
        seen = {}
        unique = []
        for s in signals:
            key = f"{s['level_price']:.8f}"
            if key not in seen or s["candle_idx"] > seen[key]["candle_idx"]:
                seen[key] = s
        unique = list(seen.values())

        # Сортируем по свежести (последний сигнал первый)
        unique.sort(key=lambda x: x["candle_idx"], reverse=True)
        return unique

    def _check_level(
        self, candles: list[dict], volumes: list[float], level_price: float
    ) -> list[dict]:
        signals = []
        n = len(candles)

        for i in range(self.volume_sma_period, n):
            c = candles[i]
            prev = candles[i - 1]

            # SMA объёма до текущей свечи
            vol_sma = sum(volumes[i - self.volume_sma_period : i]) / self.volume_sma_period
            vol_ratio = c["volume"] / vol_sma if vol_sma > 0 else 0

            tol = level_price * (self.level_tolerance_pct / 100)

            # ── Проверка ПРОБОЯ ВВЕРХ ──
            if prev["close"] <= level_price + tol and c["close"] > level_price + tol:
                if vol_ratio >= self.volume_multiplier:
                    # Проверяем не вернётся ли цена (ложный пробой)
                    if self._check_return_below(candles, i, level_price):
                        signals.append(self._make_signal(
                            SignalType.FAKE_RETURN, level_price, i, c, vol_ratio,
                            "Пробил вверх, но вернулся ниже уровня"
                        ))
                    else:
                        signals.append(self._make_signal(
                            SignalType.BREAKOUT_UP, level_price, i, c, vol_ratio,
                            "Закрытие выше уровня + повышенный объём"
                        ))

            # ── Проверка ПРОБОЯ ВНИЗ ──
            if prev["close"] >= level_price - tol and c["close"] < level_price - tol:
                if vol_ratio >= self.volume_multiplier:
                    if self._check_return_above(candles, i, level_price):
                        signals.append(self._make_signal(
                            SignalType.FAKE_RETURN, level_price, i, c, vol_ratio,
                            "Пробил вниз, но вернулся выше уровня"
                        ))
                    else:
                        signals.append(self._make_signal(
                            SignalType.BREAKOUT_DOWN, level_price, i, c, vol_ratio,
                            "Закрытие ниже уровня + повышенный объём"
                        ))

            # ── Проверка ПИН-БАРА ──
            pinbar = self._check_pinbar(c, level_price)
            if pinbar:
                signals.append(self._make_signal(
                    SignalType.FAKE_PINBAR, level_price, i, c, vol_ratio,
                    pinbar
                ))

        return signals

    def _check_return_below(
        self, candles: list[dict], break_idx: int, level: float
    ) -> bool:
        """П��оверяем вернулась ли цена ниже уровня за N свечей после пробоя вверх"""
        n = len(candles)
        end = min(break_idx + self.return_candles + 1, n)
        for j in range(break_idx + 1, end):
            if candles[j]["close"] < level:
                return True
        return False

    def _check_return_above(
        self, candles: list[dict], break_idx: int, level: float
    ) -> bool:
        """Проверяем вернулась ли цена выше уровня за N свечей после пробоя вниз"""
        n = len(candles)
        end = min(break_idx + self.return_candles + 1, n)
        for j in range(break_idx + 1, end):
            if candles[j]["close"] > level:
                return True
        return False

    def _check_pinbar(self, candle: dict, level: float) -> Optional[str]:
        """Проверяем является ли свеча пин-баром за уровнем"""
        o, h, l, cl = candle["open"], candle["high"], candle["low"], candle["close"]
        full_range = h - l
        if full_range == 0:
            return None

        body_top = max(o, cl)
        body_bot = min(o, cl)
        upper_wick = h - body_top
        lower_wick = body_bot - l

        # Пин-бар ВЫШЕ уровня (хвост вверх, тело осталось внизу)
        if h > level and cl <= level and o <= level:
            if upper_wick / full_range >= self.pinbar_wick_ratio:
                return "Пин-бар: хвост выше уровня, закрытие ниже"

        # Пин-бар НИЖЕ уровня (хвост вниз, тело осталось вверху)
        if l < level and cl >= level and o >= level:
            if lower_wick / full_range >= self.pinbar_wick_ratio:
                return "Пин-бар: хвост ниже уровня, закрытие выше"

        return None

    def _make_signal(
        self,
        signal: SignalType,
        level_price: float,
        idx: int,
        candle: dict,
        vol_ratio: float,
        details: str,
    ) -> dict:
        return {
            "signal": signal.value,
            "level_price": round(level_price, 8),
            "candle_idx": idx,
            "open_time": candle["open_time"],
            "close": candle["close"],
            "high": candle["high"],
            "low": candle["low"],
            "volume_ratio": round(vol_ratio, 2),
            "details": details,
        }