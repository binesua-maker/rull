"""
Определение ключевых уровней поддержки/сопротивления:
1. По объёму (Volume Profile)
2. По свечным хвостам (Wick Rejections)
"""

import numpy as np
from typing import Optional


class LevelDetector:
    def __init__(
        self,
        volume_bins: int = 50,
        volume_threshold: float = 1.5,
        wick_ratio: float = 0.6,
        min_touches: int = 2,
        cluster_pct: float = 0.3,
    ):
        """
        volume_bins:       кол-во бинов для Volume Profile
        volume_threshold:  порог аномального объёма (x от среднего)
        wick_ratio:        минимальная длина хвоста (доля от всей свечи)
        min_touches:       минимум касаний для подтверждения уровня
        cluster_pct:       % расстояния для кластеризации уровней
        """
        self.volume_bins = volume_bins
        self.volume_threshold = volume_threshold
        self.wick_ratio = wick_ratio
        self.min_touches = min_touches
        self.cluster_pct = cluster_pct

    def detect_levels(self, candles: list[dict]) -> list[dict]:
        """
        Возвращает список уровней:
        [{'price': 68450.0, 'type': 'volume|wick|both', 'strength': 3, 'touches': 4}]
        """
        if len(candles) < 20:
            return []

        volume_levels = self._volume_profile_levels(candles)
        wick_levels = self._wick_rejection_levels(candles)

        # Объединяем и кластеризуем
        all_levels = volume_levels + wick_levels
        merged = self._cluster_levels(all_levels, candles)

        # Сортируем по силе
        merged.sort(key=lambda x: x["strength"], reverse=True)
        return merged[:15]  # Топ-15 уровней

    # ──────────────────────────────────────────────
    #  Volume Profile — уровни с аномальным объёмом
    # ──────────────────────────────────────────────
    def _volume_profile_levels(self, candles: list[dict]) -> list[dict]:
        highs = [c["high"] for c in candles]
        lows = [c["low"] for c in candles]
        price_min, price_max = min(lows), max(highs)

        if price_max == price_min:
            return []

        bin_size = (price_max - price_min) / self.volume_bins
        volume_profile = np.zeros(self.volume_bins)

        for c in candles:
            c_low, c_high, vol = c["low"], c["high"], c["volume"]
            for i in range(self.volume_bins):
                bin_low = price_min + i * bin_size
                bin_high = bin_low + bin_size
                # Пересечение свечи с бином
                overlap = max(0, min(c_high, bin_high) - max(c_low, bin_low))
                candle_range = c_high - c_low if c_high != c_low else 1e-10
                volume_profile[i] += vol * (overlap / candle_range)

        avg_vol = np.mean(volume_profile)
        levels = []

        for i in range(self.volume_bins):
            if volume_profile[i] > avg_vol * self.volume_threshold:
                price = price_min + (i + 0.5) * bin_size
                strength = volume_profile[i] / avg_vol
                levels.append({
                    "price": round(price, 8),
                    "type": "volume",
                    "strength": round(strength, 2),
                    "touches": 0,
                })

        return levels

    # ──────────────────────────────────────────────
    #  Wick Rejections — уровни по хвостам свечей
    # ──────────────────────────────────────────────
    def _wick_rejection_levels(self, candles: list[dict]) -> list[dict]:
        wick_prices = []

        for c in candles:
            o, h, l, cl = c["open"], c["high"], c["low"], c["close"]
            full_range = h - l
            if full_range == 0:
                continue

            body_top = max(o, cl)
            body_bot = min(o, cl)

            upper_wick = h - body_top
            lower_wick = body_bot - l

            # Верхний хвост — уровень сопротивления
            if upper_wick / full_range >= self.wick_ratio:
                wick_prices.append({"price": h, "side": "resistance"})

            # Нижний хвост — уровень поддержки
            if lower_wick / full_range >= self.wick_ratio:
                wick_prices.append({"price": l, "side": "support"})

        # Кластеризуем хвосты
        if not wick_prices:
            return []

        prices = sorted([w["price"] for w in wick_prices])
        avg_price = np.mean(prices) if prices else 1
        tolerance = avg_price * (self.cluster_pct / 100)

        clusters: list[list[float]] = []
        current_cluster = [prices[0]]

        for p in prices[1:]:
            if p - current_cluster[-1] <= tolerance:
                current_cluster.append(p)
            else:
                clusters.append(current_cluster)
                current_cluster = [p]
        clusters.append(current_cluster)

        levels = []
        for cluster in clusters:
            if len(cluster) >= self.min_touches:
                avg = np.mean(cluster)
                levels.append({
                    "price": round(avg, 8),
                    "type": "wick",
                    "strength": len(cluster),
                    "touches": len(cluster),
                })

        return levels

    # ──────────────────────────────────────────────
    #  Кластеризация и слияние всех уровней
    # ──────────────────────────────────────────────
    def _cluster_levels(
        self, levels: list[dict], candles: list[dict]
    ) -> list[dict]:
        if not levels:
            return []

        levels.sort(key=lambda x: x["price"])
        avg_price = np.mean([c["close"] for c in candles])
        tolerance = avg_price * (self.cluster_pct / 100)

        merged: list[dict] = []
        used = [False] * len(levels)

        for i, lvl in enumerate(levels):
            if used[i]:
                continue
            group = [lvl]
            used[i] = True
            for j in range(i + 1, len(levels)):
                if used[j]:
                    continue
                if abs(levels[j]["price"] - lvl["price"]) <= tolerance:
                    group.append(levels[j])
                    used[j] = True

            # Средняя цена кластера
            avg_p = np.mean([g["price"] for g in group])
            total_strength = sum(g["strength"] for g in group)
            total_touches = sum(g.get("touches", 0) for g in group)
            types = list(set(g["type"] for g in group))
            level_type = "both" if len(types) > 1 else types[0]

            # Подсчитаем реальные касания
            real_touches = 0
            for c in candles:
                if abs(c["high"] - avg_p) / avg_p < self.cluster_pct / 100:
                    real_touches += 1
                elif abs(c["low"] - avg_p) / avg_p < self.cluster_pct / 100:
                    real_touches += 1

            merged.append({
                "price": round(avg_p, 8),
                "type": level_type,
                "strength": round(total_strength, 2),
                "touches": max(total_touches, real_touches),
            })

        return merged