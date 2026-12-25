"""TelegramNotifier — 큐 기반 비동기 메시지 전송.

send() 는 즉시 리턴 (큐에 적재) — 트레이딩 루프를 절대 블로킹하지 않는다.
별도 sender 스레드가 rate-limit 및 3회 재시도를 처리한다.
"""

import html
import os
import queue
import re
import threading
import time
from typing import Any, Optional

import requests

from notification.message_builder import (
    is_card,
    build_api_error,
    build_api_recovered,
    build_auto_rebase,
    build_clock_offset_alert,
    build_bot_restarted,
    build_bot_started,
    build_bot_stopped,
    build_buy_filled,
    build_catchup,
    build_daily_report,
    build_db_backup_alert,
    build_hourly_status,
    build_low_balance_alert,
    build_auto_resume,
    build_auto_resume_held,
    build_orphan_order_alert,
    build_sell_blocked_alert,
    build_max_round,
    build_order_cancelled,
    build_partial_fill_alert,
    build_sell_filled,
    build_strategy_settings_changed,
    build_system_settings_changed,
    build_time_sync_alert,
    build_virtual_catchup,
    build_watchdog_alert,
)
from utils.logger import get_logger

_log = get_logger("notification.telegram")

_API_URL   = "https://api.telegram.org/bot{token}/sendMessage"
_DOC_URL   = "https://api.telegram.org/bot{token}/sendDocument"
_DOC_MAX_BYTES = 50 * 1024 * 1024  # Bot API 파일 업로드 한도
_TIMEOUT   = 10      # HTTP 요청 타임아웃 (초)
_RATE_GAP  = 1.0     # 전송 최소 간격 (초)
_MAX_RETRY = 3
_QUEUE_MAX = 100     # 큐 최대 크기 (초과 시 오래된 메시지 폐기)
# message_builder 가 <b>/<pre> 태그를 붙여 보내므로 HTML 모드로 전송한다.
# 동적 값 이스케이프는 message_builder.card() 가 책임진다.
_PARSE_MODE = "HTML"

_TAG_RE = re.compile(r"<[^>]+>")


def _strip_html(text: str) -> str:
    """HTML 파싱 실패 시 평문 폴백용 — 태그 제거 + 엔티티 복원."""
    plain = _TAG_RE.sub("", text)
    return html.unescape(plain)


class TelegramNotifier:
    """Telegram Bot API 래퍼 — 비동기 큐 기반."""

    def __init__(self, bot_token: str, chat_id: str):
        self._token   = bot_token
        self._chat_id = str(chat_id)
        self._enabled = bool(bot_token and chat_id)
        self._queue: queue.Queue[Optional[str]] = queue.Queue(maxsize=_QUEUE_MAX)
        self._last_sent: float = 0.0

        if self._enabled:
            self._sender_thread = threading.Thread(
                target=self._sender_loop,
                name="TelegramSender",
                daemon=True,
            )
            self._sender_thread.start()
            _log.info("텔레그램 비동기 sender 시작 (큐 용량=%d)", _QUEUE_MAX)
        else:
            _log.warning("텔레그램 비활성 (토큰 또는 CHAT_ID 미설정)")

    # ── 핵심 전송 ─────────────────────────────────────────────────────────────

    def send(self, text: str) -> bool:
        """메시지를 큐에 적재한다. 즉시 리턴 (블로킹 없음).

        큐가 가득 찬 경우에만 False 반환.
        """
        if not self._enabled:
            return False
        try:
            self._queue.put_nowait(text)
            return True
        except queue.Full:
            _log.warning("텔레그램 큐 가득 참 — 메시지 폐기 (%.40s...)", text.replace("\n", " "))
            return False

    def send_document(self, path: str, caption: str = "", silent: bool = True) -> bool:
        """파일을 텔레그램 채팅으로 업로드한다 (동기 — 호출 스레드에서 바로 전송).

        텍스트 큐(send)와 달리 결과를 호출자가 알아야 하는 용도(외부 백업)라
        동기로 보낸다. silent=True 면 알림음 없이 전송한다. caption 은 평문.
        """
        if not self._enabled:
            return False
        try:
            size = os.path.getsize(path)
        except OSError as exc:
            _log.error("텔레그램 파일 전송 실패 — 파일 없음: %s (%s)", path, exc)
            return False
        if size > _DOC_MAX_BYTES:
            _log.error("텔레그램 파일 전송 불가 — 50MB 초과 (%d bytes): %s", size, path)
            return False

        url  = _DOC_URL.format(token=self._token)
        data = {"chat_id": self._chat_id, "caption": caption[:1000],
                "disable_notification": "true" if silent else "false"}
        for attempt in range(_MAX_RETRY):
            try:
                with open(path, "rb") as fh:
                    resp = requests.post(
                        url, data=data,
                        files={"document": (os.path.basename(path), fh)},
                        timeout=(10, 120),
                    )
                if resp.status_code == 200:
                    return True
                if resp.status_code == 429:
                    retry_after = resp.json().get("parameters", {}).get("retry_after", 5)
                    time.sleep(retry_after)
                    continue
                _log.warning("텔레그램 파일 전송 실패 (HTTP %d, 시도 %d/%d): %.200s",
                             resp.status_code, attempt + 1, _MAX_RETRY, resp.text)
            except requests.RequestException as exc:
                _log.warning("텔레그램 파일 전송 오류 (시도 %d/%d): %s",
                           attempt + 1, _MAX_RETRY, exc)
            if attempt < _MAX_RETRY - 1:
                time.sleep(2 ** attempt)
        _log.error("텔레그램 파일 전송 최종 실패 (%d회 소진): %s", _MAX_RETRY, path)
        return False

    # ── 편의 메서드 ───────────────────────────────────────────────────────────

    def send_bot_started(
        self, symbol: str,
        trigger_mode: str = "pct", trigger_pct: float = 0.5,
        trigger_krw: float = 0.0, order_amount: float = 50000,
        max_rounds: int = 50, start_price: float = 0.0,
        trigger_pct_sell: float = 0.0, trigger_krw_sell: float = 0.0, **_: Any,
    ) -> bool:
        return self.send(build_bot_started(
            symbol, trigger_mode, trigger_pct, trigger_krw,
            order_amount, max_rounds, start_price,
            trigger_pct_sell, trigger_krw_sell,
        ))

    def send_bot_restarted(
        self, symbol: str, current_round: int, reference_price: float,
        trigger_mode: str = "pct", trigger_pct: float = 0.5,
        trigger_krw: float = 0.0, order_amount: float = 50000,
        trigger_pct_sell: float = 0.0, trigger_krw_sell: float = 0.0, **_: Any,
    ) -> bool:
        return self.send(build_bot_restarted(
            symbol, current_round, reference_price,
            trigger_mode, trigger_pct, trigger_krw, order_amount,
            trigger_pct_sell, trigger_krw_sell,
        ))

    def send_bot_stopped(
        self, symbol: str,
        current_round: int = 0, reference_price: float = 0.0,
        cancelled_orders: int = 0,
    ) -> bool:
        return self.send(build_bot_stopped(symbol, current_round, reference_price, cancelled_orders))

    def send_buy_filled(
        self, symbol: str, price: float = 0,
        qty: float = 0, round_no: int = 0, **_: Any
    ) -> bool:
        return self.send(build_buy_filled(symbol, price, qty, round_no))

    def send_sell_filled(
        self, symbol: str, price: float = 0, qty: float = 0,
        round_no: int = 0, net_pnl: float = 0, buy_price: float = 0,
        fee: float = None, points: float = 0, **_: Any
    ) -> bool:
        return self.send(build_sell_filled(symbol, price, qty, round_no, net_pnl, buy_price,
                                           fee=fee, points=points))

    def send_max_round(
        self, symbol: str, round_no: int = 0, max_rounds: int = 50, **_: Any
    ) -> bool:
        return self.send(build_max_round(symbol, round_no, max_rounds))

    def send_order_cancelled(
        self, symbol: str, order_id: str = "", side: str = "buy",
        price: float = 0, elapsed: float = 0, **_: Any
    ) -> bool:
        return self.send(build_order_cancelled(symbol, order_id, side, price, elapsed))

    def send_catchup(
        self, symbol: str, count: int = 0, gap: int = 0, price: float = 0, **_: Any
    ) -> bool:
        return self.send(build_catchup(symbol, count, gap, price))

    def send_virtual_catchup(
        self, symbol: str, count: int = 0, gap: int = 0,
        from_price: float = 0, current_price: float = 0, **_: Any
    ) -> bool:
        return self.send(build_virtual_catchup(symbol, count, gap, from_price, current_price))

    def send_auto_rebase(
        self, symbol: str, old_price: float = 0, new_price: float = 0, **_: Any
    ) -> bool:
        return self.send(build_auto_rebase(symbol, old_price, new_price))

    def send_api_error(self, symbol: str, error: str = "", **_: Any) -> bool:
        return self.send(build_api_error(symbol, error))

    def send_api_recovered(self, symbol: str, minutes: int = 0, errors: int = 0, **_: Any) -> bool:
        return self.send(build_api_recovered(symbol, minutes, errors))

    def send_time_sync_alert(self, success: bool, reason: str = "") -> bool:
        return self.send(build_time_sync_alert(success, reason))

    def send_clock_offset_alert(self, skew_sec: float = 0.0, **_: Any) -> bool:
        return self.send(build_clock_offset_alert(skew_sec))

    def send_db_backup_alert(self, success: bool, detail: str = "") -> bool:
        return self.send(build_db_backup_alert(success, detail))

    def send_watchdog_alert(self, symbol: str, recovered: bool) -> bool:
        return self.send(build_watchdog_alert(symbol, recovered))

    def send_low_balance_alert(
        self, symbol: str, krw: float = 0, order_amount: float = 0, **_: Any
    ) -> bool:
        return self.send(build_low_balance_alert(symbol, krw, order_amount))

    def send_sell_blocked(
        self, symbol: str, currency: str = "", needed: float = 0,
        available: float = 0, **_: Any
    ) -> bool:
        return self.send(build_sell_blocked_alert(symbol, currency or symbol, needed, available))

    def send_orphan_order(
        self, symbol: str, side: str = "", price: float = 0,
        order_id: str = "", result: str = "", **_: Any
    ) -> bool:
        return self.send(build_orphan_order_alert(symbol, side, price, order_id, result))

    def send_auto_resume(self, resumed: list, failed: list, downtime_sec: float = 0) -> bool:
        return self.send(build_auto_resume(resumed, failed, downtime_sec))

    def send_auto_resume_held(self, targets: list, reason: str = "") -> bool:
        return self.send(build_auto_resume_held(targets, reason))

    def send_partial_fill(
        self, symbol: str, side: str = "buy", qty: float = 0,
        price: float = 0, leftover: float = 0, **_: Any
    ) -> bool:
        return self.send(build_partial_fill_alert(symbol, side, qty, price, leftover))

    def send_hourly_status(self, hour: int, statuses: list[dict]) -> bool:
        return self.send(build_hourly_status(hour, statuses))

    def send_daily_report(
        self, date: str, symbol_data: list[dict],
        total_krw: float = 0, balances: dict | None = None,
        prices: dict | None = None,
    ) -> bool:
        return self.send(build_daily_report(date, symbol_data, total_krw, balances or {}, prices or {}))

    def send_strategy_settings_changed(self, symbol: str, changes: dict[str, tuple[str, str]]) -> bool:
        return self.send(build_strategy_settings_changed(symbol, changes))

    def send_system_settings_changed(self, changes: list[str]) -> bool:
        return self.send(build_system_settings_changed(changes))

    # ── 내부 ─────────────────────────────────────────────────────────────────

    def _sender_loop(self) -> None:
        """백그라운드 스레드: 큐에서 메시지를 꺼내 rate-limit + 재시도 전송."""
        while True:
            try:
                text = self._queue.get(timeout=60)
            except queue.Empty:
                continue

            if text is None:  # stop sentinel
                break

            elapsed = time.monotonic() - self._last_sent
            if elapsed < _RATE_GAP:
                time.sleep(_RATE_GAP - elapsed)

            if self._send_with_retry(text):
                self._last_sent = time.monotonic()
            else:
                _log.warning(
                    "텔레그램 최종 전송 실패 — 메시지 폐기: %.60s",
                    text.replace("\n", " "),
                )

    def _send_with_retry(self, text: str) -> bool:
        url = _API_URL.format(token=self._token)
        # card() 를 거치지 않은 평문(예: magic_split 의 타임아웃 경고)은 여기서
        # 이스케이프한다 — 호출부가 이스케이프를 잊어도 400이 나지 않게.
        body = text if is_card(text) else html.escape(text, quote=False)
        payload = {"chat_id": self._chat_id, "text": body,
                   "parse_mode": _PARSE_MODE}

        for attempt in range(_MAX_RETRY):
            try:
                resp = requests.post(url, json=payload, timeout=_TIMEOUT)
                if resp.status_code == 200:
                    return True
                if resp.status_code == 400 and payload.get("parse_mode"):
                    # HTML 파싱 실패 — 태그를 벗겨 평문으로 한 번 더 시도한다.
                    # 포맷 버그 하나 때문에 체결 알림이 통째로 사라지는 것을 막는
                    # 마지막 안전망이라 재시도 횟수와 무관하게 즉시 폴백한다.
                    _log.warning("텔레그램 HTML 파싱 실패 — 평문으로 재전송: %.80s",
                                 text.replace(chr(10), " "))
                    payload = {"chat_id": self._chat_id, "text": _strip_html(text)}
                    continue
                if resp.status_code == 429:
                    retry_after = resp.json().get("parameters", {}).get("retry_after", 5)
                    _log.warning("텔레그램 rate limit — %d초 대기 (시도 %d/%d)", retry_after, attempt + 1, _MAX_RETRY)
                    time.sleep(retry_after)
                    continue
                _log.warning(
                    "텔레그램 전송 실패 (HTTP %d, 시도 %d/%d)",
                    resp.status_code, attempt + 1, _MAX_RETRY,
                )
            except requests.RequestException as exc:
                # 재시도로 대부분 복구되므로 WARNING. 3회 모두 실패하면 아래에서 ERROR.
                _log.warning(
                    "텔레그램 요청 오류 (시도 %d/%d): %s",
                    attempt + 1, _MAX_RETRY, exc,
                )

            if attempt < _MAX_RETRY - 1:
                time.sleep(2 ** attempt)  # 1 → 2 → (끝)

        _log.error("텔레그램 전송 최종 실패 (3회 소진)")
        return False
