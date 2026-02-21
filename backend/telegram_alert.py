"""
Telegram-уведомления о сигналах.
"""

import httpx
import os
from typing import Optional


class TelegramAlert:
    def __init__(
        self,
        bot_token: Optional[str] = None,
        chat_id: Optional[str] = None,
    ):
        self.bot_token = bot_token or os.getenv("TELEGRAM_BOT_TOKEN", "")
        self.chat_id = chat_id or os.getenv("TELEGRAM_CHAT_ID", "")
        self.enabled = bool(self.bot_token and self.chat_id)

    async def send(self, message: str):
        if not self.enabled:
            return

        url = f"https://api.telegram.org/bot{self.bot_token}/sendMessage"
        async with httpx.AsyncClient() as client:
            try:
                await client.post(url, json={
                    "chat_id": self.chat_id,
                    "text": message,
                    "parse_mode": "HTML",
                })
            except Exception as e:
                print(f"[Telegram] Error: {e}")

    def format_signal(self, symbol: str, signal: dict, interval: str) -> str:
        emoji = {
            "BREAKOUT_UP": "🟢⬆️",
            "BREAKOUT_DOWN": "🔴⬇️",
            "FAKE_RETURN": "🟡↩️",
            "FAKE_PINBAR": "🟡📌",
        }
        e = emoji.get(signal["signal"], "⚪")
        return (
            f"{e} <b>{symbol}</b> [{interval}]\n"
            f"Сигнал: <b>{signal['signal']}</b>\n"
            f"Уровень: <code>{signal['level_price']}</code>\n"
            f"Цена: <code>{signal['close']}</code>\n"
            f"Объём: <b>{signal['volume_ratio']}x</b> от среднего\n"
            f"📝 {signal['details']}"
        )