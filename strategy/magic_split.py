"""MagicSplit 메인 루프 — Thread 실행, 1초 폴링, 체결 처리."""

import threading
import time
from typing import Optional

from database.connection import configure as db_configure, get_connection
from database.models import create_tables
from database.order_repo import (
    get_filled_buy_for_round,
    get_latest_filled_buy,
    get_open_orders,
    save_catchup_order,
    save_order,
    update_order,
    update_order_fill,
)
from database.pnl_repo import add_trade_pnl
from database.state_repo import (
    decrement_round,
    get_state,
    increment_round,
    set_reference_price,
    set_start_price,
    upsert_state,
)
from order.canceller import cancel_confirmed
from portfolio.balance import check_buy_feasible, check_sell_feasible
from strategy.circuit_breaker import CircuitBreaker
from strategy.trigger import (
    buy_order_price,
    buy_order_price_krw,
    sell_order_price,
    sell_order_price_krw,
    should_buy,
    should_buy_krw,
    should_sell,
    should_sell_krw,
)
from strategy.volatility import VolatilityMeter
from utils.logger import get_logger
from utils.math_utils import calc_pnl, calc_quantity, get_point_rate, round_price
from utils.time_utils import now_kst_str

_log = get_logger("strategy.magic_split")

# 루프 오류 알림 — 연속 N회 실패 시 첫 알림, 이후 장애가 이어지면 이 간격으로만 재알림
_ERROR_ALERT_AFTER = 10
_ERROR_REMIND_SEC  = 3600


def _short(exc: BaseException, limit: int = 300) -> str:
    """알림용 오류 문자열 — 거래소가 HTML 페이지를 통째로 돌려줘도 길어지지 않게."""
    text = " ".join(str(exc).split())
    return text if len(text) <= limit else text[:limit] + "…"


class MagicSplit:
    """매직스플릿 전략 실행기."""

    def __init__(
        self,
        symbol: str,
        exchange,
        cfg: dict,
        notifier=None,
    ):
        self._symbol = symbol
        self._exchange = exchange
        self._cfg = cfg
        self._notifier = notifier

        pair = cfg["pairs"][symbol]
        self._ticker       = pair["ticker"]
        self._max_rounds   = pair["max_rounds"]
        self._order_amount = pair["order_amount"]
        self._poll_interval  = cfg["strategy"]["price_poll_interval"]
        self._order_timeout  = cfg["strategy"]["order_timeout"]
        self._sell_extra_pct = cfg["strategy"]["sell_extra_pct"]

        # 런타임 상태
        self._running = False
        self._thread: Optional[threading.Thread] = None
        self._reference_price = 0.0
        self._start_price     = 0.0
        self._current_round   = 0
        self._is_resume       = False

        # 미체결 주문 추적
        self._pending_buy:  Optional[dict] = None   # {order_id, placed_at}
        self._pending_sell: Optional[dict] = None

        # 최대 차수 알림 중복 방지
        self._max_round_notified = False
        # 잔고 부족 알림 중복 방지 (잔고 회복 시 자동 리셋)
        self._balance_warned = False
        self._sell_balance_warned = False  # 매도용 코인 부족 알림 (매도 주문 성공 시 리셋)
        # 자동 시작가 트레일링(래칫) 마지막 판단 시각
        self._last_rebase_check = 0.0

        self._volatility      = VolatilityMeter(exchange, symbol, self._ticker, cfg)
        self._circuit_breaker = CircuitBreaker(symbol, cfg)

    # ── 생명주기 ──────────────────────────────────────────────────────────────

    def start(self, virtual_catchup: bool = False) -> None:
        """DB에서 이전 상태를 복구하고 루프 스레드를 시작한다."""
        if self._running:
            return
        self._circuit_breaker.reset()
        self._last_rebase_check = time.monotonic()
        self._restore_state(virtual_catchup=virtual_catchup)
        self._running = True
        upsert_state(self._symbol, reference_price=self._reference_price,
                     current_round=self._current_round, is_running=True)
        self._thread = threading.Thread(
            target=self._loop,
            name=f"MagicSplit-{self._symbol}",
            daemon=True,
        )
        self._thread.start()
        _log.info("봇 시작: %s (기준가=%s 차수=%d)",
                  self._symbol, self._reference_price, self._current_round)

    def reset_state(self) -> None:
        """런타임 상태와 DB를 초기화한다 (전략 첫 시작 전 호출)."""
        self._reference_price    = 0.0
        self._current_round      = 0
        self._is_resume          = False
        self._pending_buy        = None
        self._pending_sell       = None
        self._max_round_notified = False
        self._balance_warned     = False
        upsert_state(self._symbol, reference_price=0.0, current_round=0, is_running=False)
        _log.info("상태 초기화: %s", self._symbol)

    def stop(self) -> None:
        """루프를 중지한다. 미체결 주문 취소는 호출자(BotManager)가 담당한다."""
        self._running = False
        if self._thread and self._thread.is_alive():
            # 진행 중인 틱(취소 확정 대기 등)이 끝나야 이후 cancel_all 이 그 틱에서
            # 낸 주문까지 잡는다 — 너무 짧으면 중지 후 주문이 남는다.
            self._thread.join(timeout=30)
            if self._thread.is_alive():
                _log.warning("봇 중지 타임아웃 — 스레드가 30초 후에도 실행 중: %s", self._symbol)
                if self._notifier:
                    self._notifier.send(f"⚠️ {self._symbol} 봇 중지 타임아웃\n스레드가 종료되지 않았습니다. 수동 확인이 필요합니다.")
        upsert_state(self._symbol, reference_price=self._reference_price,
                     current_round=self._current_round, is_running=False)
        _log.info("봇 중지: %s", self._symbol)

    def force_restart(self) -> None:
        """죽은 스레드를 정리하고 DB 상태로부터 재시작한다 (워치독 복구용)."""
        self._running = False
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2)
        _log.warning("워치독 복구: %s 스레드 재시작", self._symbol)
        self.start()  # _restore_state로 DB 최신 차수/기준가 복원 후 새 스레드 시작

    def set_start_price(self, new_price: float) -> bool:
        """시작가를 갱신한다.

        차수 0(아직 매수 전)이면 진행 중인 그리드가 없으므로 안전하게 즉시
        반영한다(기준가도 함께 갱신 — _tick의 초기화 블록과 동일한 불변식
        유지). 차수가 이미 진행된 상태(>0)면 기존 그리드/원가 계산을 건드리지
        않기 위해 DB에만 저장하고, 다음에 전량 매도돼 0차로 복귀했을 때
        적용되도록 예약한다. 트리거 계산식/매매 판단 로직은 그대로다.

        Returns:
            즉시 반영됐으면 True, DB에만 저장(예약)됐으면 False.
        """
        set_start_price(self._symbol, new_price)
        if self._current_round == 0:
            self._start_price = new_price
            self._reference_price = new_price
            set_reference_price(self._symbol, new_price)
            _log.info("시작가 즉시 반영: %s → %s", self._symbol, new_price)
            return True
        _log.info("시작가 예약(차수 %d, 0차 복귀 시 적용): %s → %s",
                   self._current_round, self._symbol, new_price)
        return False

    # ── 프로퍼티 ──────────────────────────────────────────────────────────────

    @property
    def is_running(self) -> bool:
        return self._running

    @property
    def is_thread_alive(self) -> bool:
        return bool(self._thread and self._thread.is_alive())

    @property
    def pending_order_ids(self) -> set:
        """지금 추적 중인 미체결 주문 번호 (남은 주문 점검용, 읽기 전용)."""
        return {p["order_id"] for p in (self._pending_buy, self._pending_sell) if p}

    @property
    def is_resume(self) -> bool:
        return self._is_resume

    @property
    def current_round(self) -> int:
        return self._current_round

    @property
    def reference_price(self) -> float:
        return self._reference_price

    @property
    def symbol(self) -> str:
        return self._symbol

    @property
    def ticker(self) -> str:
        return self._ticker

    @property
    def start_price(self) -> float:
        return self._start_price

    @property
    def pending_buy_price(self) -> float:
        if self._pending_buy:
            return float(self._pending_buy.get("order_price", 0))
        if self._reference_price <= 0:
            return 0
        # 0차: 다음 매수는 reference_price - trigger가 아닌 start_price에서 발생
        if self._current_round == 0 and self._start_price > 0:
            return round_price(self._start_price)
        pair = self._cfg["pairs"][self._symbol]
        trigger_mode = pair.get("trigger_mode", "pct")
        if trigger_mode == "krw":
            return round_price(buy_order_price_krw(self._reference_price,
                                                   float(pair.get("trigger_krw", 10000))))
        return round_price(buy_order_price(self._reference_price,
                                           self._volatility.get_trigger_pct()))

    @property
    def pending_sell_price(self) -> float:
        if self._pending_sell:
            return float(self._pending_sell.get("order_price", 0))
        if self._reference_price <= 0 or self._current_round <= 0:
            return 0
        pair = self._cfg["pairs"][self._symbol]
        trigger_mode = pair.get("trigger_mode", "pct")
        if trigger_mode == "krw":
            buy_krw = float(pair.get("trigger_krw", 10000))
            return round_price(sell_order_price_krw(self._reference_price,
                                                    self._sell_trigger_krw(pair, buy_krw)))
        buy_pct = self._volatility.get_trigger_pct()
        return round_price(sell_order_price(self._reference_price,
                                            self._sell_trigger_pct(pair, buy_pct),
                                            self._sell_extra_pct))

    def _sell_trigger_krw(self, pair: dict, buy_trigger_krw: float) -> float:
        """매도 전용 KRW 트리거 간격 — 미설정/0이면 매수 간격과 동일(기존 대칭 동작 유지)."""
        return float(pair.get("trigger_krw_sell") or 0) or buy_trigger_krw

    def _sell_trigger_pct(self, pair: dict, buy_trigger_pct: float) -> float:
        """매도 전용 pct 트리거 간격 — 미설정/0이면 매수의 (ATR 동적조정 포함) 값과 동일."""
        return float(pair.get("trigger_pct_sell") or 0) or buy_trigger_pct

    @property
    def _current_order_amount(self) -> float:
        """cfg에서 현재 1회 주문금액을 동적으로 읽는다 (런타임 변경 즉시 반영)."""
        return float(self._cfg["pairs"][self._symbol].get("order_amount", self._order_amount))

    @property
    def _current_max_rounds(self) -> int:
        """cfg에서 현재 최대 차수를 동적으로 읽는다 (런타임 변경 즉시 반영)."""
        return int(self._cfg["pairs"][self._symbol].get("max_rounds", self._max_rounds))

    @property
    def _current_fee_rate(self) -> float:
        """cfg에서 현재 거래 수수료율을 동적으로 읽는다 (설정 탭 변경 즉시 반영).

        매도 체결 시점에 매번 새로 읽어야, 설정 탭에서 수수료율을 바꿨을 때
        재시작 없이도 실시간 알림·일일손익 기록에 바로 반영된다(반대로 __init__
        시점에 한 번만 캐시하면, 봇 실행 중 수수료율을 바꿔도 재시작 전까지는
        옛 값으로 계산돼 웹 대시보드의 사후 재계산 값과 어긋나 보이는 원인이 됨).
        """
        return float(self._cfg.get("exchange", {}).get("fee_rate", 0.04))

    @property
    def _current_point_rate(self) -> float:
        """cfg에서 현재 멤버십 등급 기준 포인트 적립률을 동적으로 읽는다 (즉시 반영)."""
        membership = self._cfg.get("exchange", {}).get("membership", "화이트")
        return get_point_rate(membership)

    # ── 루프 ─────────────────────────────────────────────────────────────────

    def _loop(self) -> None:
        # 오류 알림: 연속 _ERROR_ALERT_AFTER 회에 1번, 계속되면 _ERROR_REMIND_SEC 마다 1번,
        # 회복되면 복구 알림 1번. (예전엔 10회마다 알림을 보내고 카운터를 0으로 되돌려,
        # 2026-11-23 빗썸 장애 6시간 반 동안 종목당 1분 남짓마다 알림이 쏟아졌다.
        # 루프는 멈추지 않고 계속 재시도한다 — 회복되면 그대로 매매가 이어진다.)
        streak = 0
        outage_start = 0.0
        alerted_at: Optional[float] = None   # None = 이번 장애는 아직 알리지 않음
        while self._running:
            try:
                self._tick()
            except Exception as exc:
                streak += 1
                now = time.monotonic()
                if streak == 1:
                    outage_start = now
                _log.error("루프 오류 (%d연속) (%s): %s", streak, self._symbol, exc)
                if alerted_at is None:
                    if streak >= _ERROR_ALERT_AFTER:
                        self._notify_loop_error(
                            f"{streak}회 연속 오류로 매매가 멈춰 있습니다. 계속 자동 재시도 중이며, "
                            f"복구되면 다시 알려드립니다. (오류가 이어지면 "
                            f"{_ERROR_REMIND_SEC // 60}분마다 한 번만 다시 알림)\n원인: {_short(exc)}"
                        )
                        alerted_at = now
                elif now - alerted_at >= _ERROR_REMIND_SEC:
                    mins = int((now - outage_start) // 60)
                    self._notify_loop_error(
                        f"오류가 {mins}분째 계속되고 있습니다 (누적 {streak}회, 자동 재시도 중).\n"
                        f"원인: {_short(exc)}"
                    )
                    alerted_at = now
            else:
                if streak:
                    mins = int((time.monotonic() - outage_start) // 60)
                    if alerted_at is not None:
                        _log.info("루프 오류 복구 (%s): %d분, %d회", self._symbol, mins, streak)
                        if self._notifier:
                            try:
                                self._notifier.send_api_recovered(self._symbol, mins, streak)
                            except Exception as n_exc:
                                _log.warning("복구 알림 실패 (%s): %s", self._symbol, n_exc)
                    streak = 0
                    alerted_at = None
            time.sleep(self._poll_interval)

    def _notify_loop_error(self, text: str) -> None:
        if not self._notifier:
            return
        try:
            self._notifier.send_api_error(self._symbol, text)
        except Exception as n_exc:
            _log.warning("오류 알림 실패 (%s): %s", self._symbol, n_exc)

    def _tick(self) -> None:
        """단일 폴링 사이클: 현재가 조회 → 트리거 판단 → 주문."""
        current_price = self._exchange.get_current_price(self._ticker)

        cb_active = self._circuit_breaker.update(current_price)

        # 미체결 타임아웃 처리
        self._handle_timeouts()

        # 체결 확인
        self._check_fills()

        # 기준가 미설정 시: start_price가 있으면 그 값, 없으면 현재가로 초기화
        if self._reference_price <= 0:
            init_price = self._start_price if self._start_price > 0 else current_price
            self._reference_price = init_price
            set_reference_price(self._symbol, init_price)
            if self._start_price <= 0:
                self._start_price = current_price
                set_start_price(self._symbol, current_price)
            return

        pair         = self._cfg["pairs"][self._symbol]
        trigger_mode = pair.get("trigger_mode", "pct")
        trigger_pct  = self._volatility.get_trigger_pct()
        trigger_krw  = float(pair.get("trigger_krw", 10000))
        sell_trigger_pct = self._sell_trigger_pct(pair, trigger_pct)
        sell_trigger_krw = self._sell_trigger_krw(pair, trigger_krw)

        # ── 매도 (서킷브레이커 발동 시에도 매도는 허용) ─────────────────────
        if self._pending_sell is None and self._current_round > 0:
            if trigger_mode == "krw":
                # KRW 모드: 매도가 = 기준가 + 트리거 (그리드 정렬 유지)
                do_sell = should_sell_krw(current_price, self._reference_price, sell_trigger_krw)
            else:
                do_sell = should_sell(current_price, self._reference_price,
                                      sell_trigger_pct, self._sell_extra_pct)
            if do_sell:
                self._place_sell(sell_trigger_pct, trigger_mode, sell_trigger_krw)

        # ── 매수 (서킷브레이커 발동 시 중단) ─────────────────────────────────
        if not cb_active and self._pending_buy is None:
            if self._current_round >= self._current_max_rounds:
                self._notify_max_round()
            else:
                self._max_round_notified = False  # 최대차수 상향 등으로 여유가 생기면 알림 플래그 리셋
                if self._current_round == 0 and self._start_price > 0:
                    # 0차: 시작가 이하 도달 시 시작가에서 즉시 매수
                    if current_price <= self._start_price:
                        self._place_buy_at_start()
                    else:
                        # 가격이 시작가 위로 이탈 — 옵션 활성 시 자동 시작가 트레일링(래칫) 판단
                        self._maybe_auto_rebase(current_price, pair, trigger_pct, trigger_krw)
                else:
                    if trigger_mode == "krw":
                        do_buy = should_buy_krw(current_price, self._reference_price, trigger_krw)
                    else:
                        do_buy = should_buy(current_price, self._reference_price, trigger_pct)
                    if do_buy:
                        self._place_buy(trigger_pct, trigger_mode, trigger_krw)

    # ── 주문 배치 ─────────────────────────────────────────────────────────────

    def _place_buy(self, trigger_pct: float, trigger_mode: str = "pct", trigger_krw: float = 0.0) -> None:
        if trigger_mode == "krw":
            price = round_price(buy_order_price_krw(self._reference_price, trigger_krw))
        else:
            price = round_price(buy_order_price(self._reference_price, trigger_pct))
        ref = round_price(self._reference_price)
        if price >= ref:
            _log.warning("매수 생략: 반올림 후 가격(%d) ≥ 기준가(%d) — trigger가 tick 단위보다 작음",
                         price, ref)
            return
        quantity = calc_quantity(self._current_order_amount, price)
        if quantity <= 0:
            return
        feasible, reason = check_buy_feasible(
            self._exchange, self._current_order_amount,
            self._current_round, self._current_max_rounds,
        )
        if not feasible:
            _log.warning("매수 불가 (%s): %s", self._symbol, reason)
            if "KRW 잔고 부족" in reason and not self._balance_warned:
                self._balance_warned = True
                try:
                    krw = self._exchange.get_balance("KRW")
                except Exception:
                    krw = 0.0
                self._notify("low_balance", krw=krw, order_amount=self._current_order_amount)
            return
        try:
            result = self._exchange.buy_limit(self._ticker, price, quantity)
            oid = result["order_id"]
            if not oid:
                _log.error("매수 주문 실패: order_id 없음 (%s)", self._symbol)
                return
            self._pending_buy = {"order_id": oid, "placed_at": time.monotonic(),
                                 "order_price": price, "quantity": quantity}
            save_order(self._symbol, oid, "buy", price, quantity,
                       round(price * quantity, 2), self._current_round + 1)
            _log.info("매수 주문 전송: %s 가격=%d 수량=%s 금액=%d원",
                      self._symbol, price, quantity, int(price * quantity))
        except Exception as exc:
            _log.error("매수 주문 실패 (%s): %s", self._symbol, exc)

    def _place_buy_at_start(self) -> None:
        """0차 시작: 시작가에서 즉시 1차 매수 주문."""
        price = round_price(self._start_price)
        quantity = calc_quantity(self._current_order_amount, price)
        if quantity <= 0:
            return
        try:
            result = self._exchange.buy_limit(self._ticker, price, quantity)
            oid = result["order_id"]
            if not oid:
                _log.error("시작가 매수 실패: order_id 없음 (%s)", self._symbol)
                return
            self._pending_buy = {"order_id": oid, "placed_at": time.monotonic(),
                                 "order_price": price, "quantity": quantity}
            save_order(self._symbol, oid, "buy", price, quantity,
                       round(price * quantity, 2), 1)
            _log.info("시작가 매수 주문: %s 가격=%d 수량=%s", self._symbol, price, quantity)
        except Exception as exc:
            _log.error("시작가 매수 실패 (%s): %s", self._symbol, exc)

    def _maybe_auto_rebase(
        self, current_price: float, pair: dict,
        trigger_pct: float, trigger_krw: float,
    ) -> None:
        """0차 상태에서 가격이 시작가 위로 계속 유지되면 시작가를 간격 1칸씩 자동 상향한다 (선택 기능).

        포지션이 없는 0차에서만 동작하므로 자금 리스크는 없다. 급등을 감지한
        즉시 반영하지 않고 주기(auto_rebase_interval_minutes)마다 조건을 다시
        확인해 정확히 간격 1칸만 올리는 래칫 방식이라, 반짝 급등 후 급락하는
        경우에도 노출되는 손해가 "경과한 주기 수 × 간격"으로 제한된다.
        """
        if not pair.get("auto_rebase_enabled", False):
            return
        interval_min = float(self._cfg["strategy"].get("auto_rebase_interval_minutes", 30))
        now = time.monotonic()
        if now - self._last_rebase_check < interval_min * 60:
            return
        self._last_rebase_check = now

        trigger_mode = pair.get("trigger_mode", "pct")
        if trigger_mode == "krw":
            step = trigger_krw
        else:
            step = self._start_price * trigger_pct / 100
        if step <= 0 or current_price <= self._start_price + step:
            return

        old_start = self._start_price
        new_start = old_start + step
        self._start_price = new_start
        self._reference_price = new_start
        set_start_price(self._symbol, new_start)
        set_reference_price(self._symbol, new_start)
        _log.info("자동 시작가 상향(래칫): %s %s → %s (현재가=%s)",
                  self._symbol, old_start, new_start, current_price)
        self._notify("auto_rebase", old_price=old_start, new_price=new_start)

    def _place_sell(self, trigger_pct: float, trigger_mode: str = "pct", trigger_krw: float = 0.0) -> None:
        current_buy = get_filled_buy_for_round(self._symbol, self._current_round)
        if not current_buy:
            return
        quantity = current_buy["quantity"]
        if trigger_mode == "krw":
            # KRW 모드: 매도가 = 기준가 + 트리거 (그리드 정렬 유지)
            price = round_price(sell_order_price_krw(self._reference_price, trigger_krw))
        else:
            price = round_price(sell_order_price(self._reference_price,
                                                 trigger_pct, self._sell_extra_pct))
        ref = round_price(self._reference_price)
        if price <= ref:
            _log.warning("매도 생략: 반올림 후 가격(%d) ≤ 기준가(%d) — trigger가 tick 단위보다 작음",
                         price, ref)
            return
        feasible, reason = check_sell_feasible(self._exchange, self._symbol, quantity)
        if not feasible:
            _log.warning("매도 불가 (%s): %s", self._symbol, reason)
            # 수동 매도 주문이 코인을 묶어두면 봇 매도가 조용히 멈추므로 1회 알린다
            if "잔고 부족" in reason and not self._sell_balance_warned:
                self._sell_balance_warned = True
                try:
                    available = self._exchange.get_balance(self._symbol)
                except Exception:
                    available = 0.0
                self._notify("sell_blocked", currency=self._symbol,
                             needed=quantity, available=available)
            return
        try:
            result = self._exchange.sell_limit(self._ticker, price, quantity)
            oid = result["order_id"]
            if not oid:
                _log.error("매도 주문 실패: order_id 없음 (%s)", self._symbol)
                return
            self._pending_sell = {"order_id": oid, "placed_at": time.monotonic(),
                                  "order_price": price, "quantity": quantity}
            self._sell_balance_warned = False
            save_order(self._symbol, oid, "sell", price, quantity,
                       round(price * quantity, 2), self._current_round)
            _log.info("매도 주문 전송: %s 가격=%d 수량=%s", self._symbol, price, quantity)
        except Exception as exc:
            _log.error("매도 주문 실패 (%s): %s", self._symbol, exc)

    # ── 체결 확인 ─────────────────────────────────────────────────────────────

    def _check_fills(self) -> None:
        if self._pending_buy:
            self._check_one_fill(self._pending_buy["order_id"], "buy")
        if self._pending_sell:
            self._check_one_fill(self._pending_sell["order_id"], "sell")

    def _check_one_fill(self, order_id: str, side: str) -> None:
        try:
            info = self._exchange.get_order_status(order_id)
        except Exception as exc:
            _log.error("체결 조회 실패 (%s): %s", order_id, exc)
            return

        if info["status"] == "filled":
            filled_price = info.get("filled_price") or info["price"]
            update_order(order_id, "filled",
                         filled_price=filled_price, filled_at=now_kst_str())
            if side == "buy":
                order_price = (self._pending_buy or {}).get("order_price") or info.get("price", filled_price)
                self._on_buy_filled(filled_price, order_price, info.get("filled_quantity", 0))
            else:
                self._on_sell_filled(filled_price, info.get("filled_quantity", 0))

        elif info["status"] == "cancelled":
            update_order(order_id, "cancelled")
            if side == "buy":
                self._pending_buy = None
            else:
                self._pending_sell = None

    def _on_buy_filled(self, filled_price: float, order_price: float, qty: float) -> None:
        self._current_round += 1
        self._reference_price = float(order_price)  # 주문가 기준 (fill_price 드리프트 방지)
        self._pending_buy = None
        self._balance_warned = False  # 잔고 회복 후 다음 부족 상황에서 재알림하도록 리셋
        increment_round(self._symbol)
        set_reference_price(self._symbol, self._reference_price)
        _log.info("매수 체결: %s 체결가=%s 주문가=%s 차수=%d",
                  self._symbol, filled_price, order_price, self._current_round)
        self._notify("buy_filled", price=filled_price, qty=qty, round_no=self._current_round)
        if self._current_round >= self._current_max_rounds:
            self._notify_max_round()

    def _on_sell_filled(self, filled_price: float, qty: float) -> None:
        sold_round = self._current_round  # 알림용: 감소 전 저장
        buy_order = get_filled_buy_for_round(self._symbol, sold_round)
        buy_price = 0.0
        net_pnl   = 0.0
        pnl: dict = {}
        if buy_order and buy_order.get("filled_price"):
            buy_price = float(buy_order["filled_price"])
            pnl = calc_pnl(buy_price, filled_price, qty, self._current_fee_rate, self._current_point_rate)
            net_pnl = pnl["net"]
            add_trade_pnl(self._symbol, pnl["net"], pnl["fee"], pnl["points"])

        self._current_round = max(0, self._current_round - 1)
        self._pending_sell = None
        if self._current_round < self._current_max_rounds:
            self._max_round_notified = False
        decrement_round(self._symbol)

        # 이전 차수 매수 주문가로 기준가 복원 (그리드 정렬 유지)
        if self._current_round > 0:
            prev_buy = get_filled_buy_for_round(self._symbol, self._current_round)
            self._reference_price = float(prev_buy["price"]) if prev_buy else float(round_price(filled_price))
        else:
            self._reference_price = 0.0  # 0차 복귀 → 다음 tick에서 start_price로 재초기화
        set_reference_price(self._symbol, self._reference_price)

        _log.info("매도 체결: %s 가격=%s 차수=%d 복원기준가=%s",
                  self._symbol, filled_price, self._current_round, self._reference_price)
        self._notify("sell_filled", price=filled_price, qty=qty,
                     round_no=sold_round, net_pnl=net_pnl, buy_price=buy_price,
                     fee=pnl.get("fee"), points=pnl.get("points", 0.0))

    # ── 타임아웃 ──────────────────────────────────────────────────────────────

    def _handle_timeouts(self) -> None:
        now = time.monotonic()
        for attr, side in (("_pending_buy", "buy"), ("_pending_sell", "sell")):
            pending = getattr(self, attr)
            if not (pending and (now - pending["placed_at"]) > self._order_timeout):
                continue

            oid = pending["order_id"]
            # 취소 전 최종 체결 상태 확인 (부분 체결 정산용)
            try:
                info = self._exchange.get_order_status(oid)
            except Exception as exc:
                _log.error("타임아웃 상태조회 실패 (%s): %s", oid, exc)
                info = None

            ordered = float(pending.get("quantity", 0) or 0)
            filled  = float(info.get("filled_quantity", 0) or 0) if info else 0.0

            # (a) 폴링 사이 완전체결된 경우 — 취소하지 않고 체결 처리
            if info and (info["status"] == "filled" or (ordered > 0 and filled >= ordered * 0.999)):
                self._check_one_fill(oid, side)
                continue

            # 잔량 취소 — 거래소에서 취소가 "확정"된 뒤에만 다음 주문으로 넘어간다.
            # (취소 요청 실패를 무시하고 진행하면 옛 주문이 살아남아 미체결이 여러 개
            #  쌓이고, 나중에 체결돼도 기록되지 않는다 — order/canceller.py 참고)
            _log.info("주문 타임아웃 취소: %s (%s, 체결 %s/%s)", oid, side, filled, ordered)
            final = cancel_confirmed(self._exchange, oid)

            if final is None:
                # 미확정: 주문을 계속 추적하고 30초 뒤 다시 시도. 새 주문은 내지 않는다.
                pending["placed_at"] = now - self._order_timeout + 30
                if not pending.get("cancel_warned"):
                    pending["cancel_warned"] = True
                    if self._notifier:
                        self._notifier.send_api_error(
                            self._symbol,
                            f"미체결 {side} 주문 취소가 확인되지 않아 30초마다 재시도합니다: {oid}",
                        )
                continue

            if final["status"] == "filled":
                # 취소 직전에 완전 체결 — 정상 체결로 처리
                self._check_one_fill(oid, side)
                continue

            update_order(oid, "cancelled")
            # (b) 부분 체결: 취소 확정 후의 최종 체결 수량으로 정산
            final_filled = float(final.get("filled_quantity", 0) or 0)
            if final_filled > 0:
                try:
                    self._settle_partial(side, final, final_filled, pending)
                except Exception as exc:
                    _log.error("부분 체결 정산 실패 (%s): %s", self._symbol, exc)

            setattr(self, attr, None)

    def _settle_partial(self, side: str, info: dict, filled_qty: float, pending: dict) -> None:
        """타임아웃 취소 시 이미 체결된 부분을 실제 체결로 정산한다.

        매수: 보유가 생겼으므로 차수를 진행 (DB 행을 체결 수량으로 보정).
        매도: 체결분의 PnL을 실현하고 차수 감소. 미매도 잔량은 경고로 가시화.
        """
        oid          = pending["order_id"]
        order_price  = pending.get("order_price") or 0.0
        filled_price = info.get("filled_price") or order_price or 0.0
        update_order_fill(oid, filled_price=filled_price, filled_qty=filled_qty)

        if side == "buy":
            self._on_buy_filled(filled_price, order_price or filled_price, filled_qty)
            self._notify("partial_fill", side="buy", qty=filled_qty, price=filled_price)
        else:
            ordered  = float(pending.get("quantity", filled_qty) or filled_qty)
            leftover = max(0.0, ordered - filled_qty)
            self._on_sell_filled(filled_price, filled_qty)
            self._notify("partial_fill", side="sell", qty=filled_qty,
                         price=filled_price, leftover=leftover)

    # ── 알림 헬퍼 ─────────────────────────────────────────────────────────────

    def _notify(self, event: str, **kwargs) -> None:
        if self._notifier is None:
            return
        try:
            fn = getattr(self._notifier, f"send_{event}", None)
            if fn:
                fn(symbol=self._symbol, **kwargs)
        except Exception as exc:
            _log.warning("텔레그램 알림 실패 (%s): %s", event, exc)

    def _notify_max_round(self) -> None:
        if self._max_round_notified:
            return
        _log.warning("최대 차수 도달: %s (%d차)", self._symbol, self._current_round)
        self._notify("max_round", round_no=self._current_round, max_rounds=self._current_max_rounds)
        self._max_round_notified = True

    # ── 상태 복구 ─────────────────────────────────────────────────────────────

    def _restore_state(self, virtual_catchup: bool = False) -> None:
        """DB에서 이전 실행 상태를 복구한다."""
        try:
            state = get_state(self._symbol)
            if state:
                self._reference_price = float(state["reference_price"] or 0)
                self._start_price     = float(state.get("start_price") or 0)
                self._current_round   = int(state["current_round"] or 0)
                self._is_resume       = (self._current_round > 0)
                _log.info("상태 복구: %s 기준가=%s 차수=%d",
                          self._symbol, self._reference_price, self._current_round)
                # ① open 주문 동기화 (강제 중단 대비)
                self._reconcile_open_orders()
                # ② 신규 시작(fresh start) 인데 기준가가 0인 경우: 시작가를 기준가로 사용
                is_fresh_start = (self._current_round == 0 and self._start_price > 0)
                if is_fresh_start and self._reference_price <= 0:
                    self._reference_price = self._start_price
                    _log.info("신규 시작 기준가 초기화: %s → %s", self._symbol, self._start_price)
                # ③ 캐치업: 가상(virtual_catchup=True) 또는 실제 시장 매수
                if self._reference_price > 0:
                    import math as _math
                    current_price = self._exchange.get_current_price(self._ticker)

                    # 시작가 기준 예상 총 차수에서 현재 차수를 뺀 목표 개수 계산
                    target_count = None
                    if self._start_price > 0 and current_price < self._start_price:
                        pair_cfg     = self._cfg["pairs"][self._symbol]
                        t_mode       = pair_cfg.get("trigger_mode", "pct")
                        t_krw        = float(pair_cfg.get("trigger_krw", 10000))
                        t_pct        = float(pair_cfg.get("trigger_pct", 0.5))
                        if t_mode == "krw":
                            exp_total = 1 + int((self._start_price - current_price) // t_krw)
                        else:
                            exp_total = 1 + int(_math.log(current_price / self._start_price)
                                                / _math.log(1 - t_pct / 100))
                        target_count = max(0, exp_total - self._current_round)

                    if virtual_catchup:
                        self._do_virtual_catchup(current_price,
                                                 fresh_start=is_fresh_start,
                                                 target_count=target_count)
                    else:
                        self._do_catchup(current_price, fresh_start=is_fresh_start)
            else:
                upsert_state(self._symbol, reference_price=0.0,
                             current_round=0, is_running=False)
        except Exception as exc:
            _log.error("상태 복구 실패: %s", exc)

    def _reconcile_open_orders(self) -> None:
        """강제 중단 시 DB에 남은 open 주문을 거래소 실제 상태와 동기화한다."""
        open_orders = get_open_orders(self._symbol)
        if not open_orders:
            return

        _log.info("미체결 주문 복구 시작: %s %d건", self._symbol, len(open_orders))
        changed = False

        for order in open_orders:
            oid  = order["order_id"]
            side = order["side"]
            try:
                info   = self._exchange.get_order_status(oid)
                status = info["status"]

                if status == "open":
                    # 아직 미체결 → 취소하고 "확정"될 때까지 확인 (루프 재시작 후 조건
                    # 만족 시 새로 주문). 취소 대기 중 체결될 수 있으므로 최종 상태로 판단.
                    final = cancel_confirmed(self._exchange, oid)
                    if final is None:
                        _log.error("미체결 %s 주문 취소 미확정 — DB open 유지: %s", side, oid)
                        if self._notifier:
                            self._notifier.send_api_error(
                                self._symbol,
                                f"재시작 중 미체결 {side} 주문 취소가 확인되지 않았습니다. "
                                f"빗썸 앱에서 직접 확인하세요: {oid}",
                            )
                        continue
                    info, status = final, final["status"]

                # 취소됐지만 그 전에 일부 체결된 경우 — 체결분만큼 실제 체결로 처리
                partial_qty = float(info.get("filled_quantity") or 0)
                if status == "cancelled" and partial_qty > 0:
                    update_order_fill(oid,
                                      filled_price=float(info.get("filled_price") or order["price"]),
                                      filled_qty=partial_qty)
                    _log.warning("부분 체결 후 취소된 주문 복구: %s %s 체결수량=%s",
                                 side, oid, partial_qty)
                    status = "filled"

                if status == "filled":
                    filled_price = float(info.get("filled_price") or order["price"])
                    filled_qty   = float(info.get("filled_quantity") or order["quantity"])
                    update_order(oid, "filled",
                                 filled_price=filled_price, filled_at=now_kst_str())

                    if side == "buy":
                        self._current_round  += 1
                        self._reference_price = float(order["price"])  # 주문가 기준
                        _log.info("매수 체결 복구: %s 주문가=%s 차수=%d",
                                  self._symbol, order["price"], self._current_round)
                    else:  # sell
                        latest_buy = get_latest_filled_buy(self._symbol)
                        if latest_buy and latest_buy.get("filled_price"):
                            pnl = calc_pnl(
                                float(latest_buy["filled_price"]),
                                filled_price, filled_qty,
                                self._current_fee_rate, self._current_point_rate,
                            )
                            add_trade_pnl(self._symbol, pnl["net"], pnl["fee"], pnl["points"])
                        self._current_round = max(0, self._current_round - 1)
                        if self._current_round > 0:
                            prev_buy = get_filled_buy_for_round(self._symbol, self._current_round)
                            self._reference_price = float(prev_buy["price"]) if prev_buy else float(round_price(filled_price))
                        else:
                            self._reference_price = 0.0
                        _log.info("매도 체결 복구: %s 가격=%s 차수=%d 복원기준가=%s",
                                  self._symbol, filled_price, self._current_round, self._reference_price)
                    changed = True

                else:  # cancelled (체결 없음)
                    update_order(oid, "cancelled")
                    _log.info("미체결 %s 주문 취소 확정: %s", side, oid)

            except Exception as exc:
                _log.error("주문 복구 실패 (%s): %s", oid, exc)

        if changed:
            upsert_state(self._symbol,
                         reference_price=self._reference_price,
                         current_round=self._current_round)
            _log.info("복구 완료: %s 기준가=%s 차수=%d",
                      self._symbol, self._reference_price, self._current_round)

    def _do_catchup(self, current_price: float, fresh_start: bool = False) -> None:
        """중단 중 지나친 트리거 레벨을 매수로 채운다."""
        if current_price <= 0 or self._reference_price <= 0:
            return

        pair         = self._cfg["pairs"][self._symbol]
        trigger_mode = pair.get("trigger_mode", "pct")
        trigger_krw  = float(pair.get("trigger_krw", 10000))
        trigger_pct  = float(pair.get("trigger_pct", 0.5))
        max_catchup  = int(self._cfg["strategy"].get("catchup_max", 10))

        if trigger_mode == "krw":
            gap = int((self._reference_price - current_price) // trigger_krw)
        else:
            step = self._reference_price * trigger_pct / 100
            gap  = int((self._reference_price - current_price) // step) if step > 0 else 0

        if fresh_start:
            gap += 1  # 시작가 레벨 자체를 첫 번째 매수로 포함

        if gap <= 0:
            return

        room = self._current_max_rounds - self._current_round
        try:
            balance_krw = self._exchange.get_balance("KRW")
            affordable  = int(float(balance_krw) // self._current_order_amount)
        except Exception:
            affordable  = gap

        n = min(gap, room, max_catchup, affordable)
        if n <= 0:
            _log.info("캐치업 생략: %s (갭=%d, room=%d, affordable=%d)",
                      self._symbol, gap, room, affordable)
            return

        _log.info("캐치업 매수 시작: %s %d/%d회 (기준가=%s → 현재가=%s)",
                  self._symbol, n, gap, self._reference_price, current_price)

        grid_prices = []
        g = self._reference_price
        if fresh_start and n >= 1:
            grid_prices.append(round_price(g))  # 시작가 자체가 1차 그리드
            n_loop = n - 1
        else:
            n_loop = n
        for _ in range(n_loop):
            if trigger_mode == "krw":
                g = g - trigger_krw
            else:
                g = g * (1 - trigger_pct / 100)
            grid_prices.append(round_price(g))

        done = 0
        for intended_price in grid_prices:
            quantity = calc_quantity(self._current_order_amount, current_price)
            if quantity <= 0:
                break
            try:
                result = self._exchange.buy_limit(self._ticker, current_price, quantity)
                oid    = result["order_id"]

                filled_price = current_price
                for _ in range(60):
                    time.sleep(1)
                    info = self._exchange.get_order_status(oid)
                    if info["status"] == "filled":
                        filled_price = info.get("filled_price") or current_price
                        break
                    if info["status"] == "cancelled":
                        _log.warning("캐치업 주문 취소됨: %s", oid)
                        oid = None
                        break

                if oid is None:
                    continue

                self._current_round += 1
                save_catchup_order(
                    self._symbol, oid, "buy",
                    grid_price=intended_price,
                    filled_price=filled_price,
                    quantity=quantity,
                    amount=round(filled_price * quantity, 2),
                    round_no=self._current_round,
                )
                done += 1

            except Exception as exc:
                _log.error("캐치업 매수 실패 (%d/%d): %s", done + 1, n, exc)
                break

        if done > 0:
            self._reference_price = current_price
            upsert_state(self._symbol,
                         reference_price=current_price,
                         current_round=self._current_round)
            _log.info("캐치업 완료: %s %d회, 새 기준가=%s, 차수=%d",
                      self._symbol, done, current_price, self._current_round)
            self._notify("catchup", count=done, gap=gap, price=current_price)

    def _do_virtual_catchup(
        self, current_price: float, fresh_start: bool = False, target_count: int = None
    ) -> None:
        """그리드 레벨을 가상 체결로 채운다 (실제 주문 없음).

        target_count가 지정되면 그 개수만큼 채우고, start_price 기반 그리드 가격을 사용한다.
        미지정 시 reference_price 기준으로 갭을 계산한다 (start_price 미설정 시 폴백).
        KRW 잔고 / catchup_max 제한을 받지 않는다.
        """
        if current_price <= 0 or self._reference_price <= 0:
            return

        import math as _math
        pair         = self._cfg["pairs"][self._symbol]
        trigger_mode = pair.get("trigger_mode", "pct")
        trigger_krw  = float(pair.get("trigger_krw", 10000))
        trigger_pct  = float(pair.get("trigger_pct", 0.5))

        if target_count is not None:
            gap = target_count
        else:
            # start_price 미설정 시 reference_price 기반 폴백
            if trigger_mode == "krw":
                gap = int((self._reference_price - current_price) // trigger_krw)
            else:
                step = self._reference_price * trigger_pct / 100
                gap  = int((self._reference_price - current_price) // step) if step > 0 else 0
            if fresh_start:
                gap += 1

        if gap <= 0:
            return

        room = self._current_max_rounds - self._current_round
        n    = min(gap, room)
        if n <= 0:
            _log.info("가상 캐치업 생략: %s (갭=%d, room=%d)", self._symbol, gap, room)
            return

        original_ref = self._reference_price
        _log.info("가상 캐치업 시작: %s %d/%d 차수 (기준가=%s → 현재가=%s)",
                  self._symbol, n, gap, original_ref, current_price)

        # 시작가 기반 그리드 가격 생성 (정합성 보장)
        grid_prices = []
        if self._start_price > 0:
            for i in range(n):
                k = self._current_round + i + 1  # 1차 = 시작가 레벨
                if trigger_mode == "krw":
                    gp = self._start_price - (k - 1) * trigger_krw
                else:
                    gp = self._start_price * ((1 - trigger_pct / 100) ** (k - 1))
                grid_prices.append(round_price(gp))
        else:
            # start_price 미설정 시 reference_price 기반 폴백
            g = self._reference_price
            if fresh_start and n >= 1:
                grid_prices.append(round_price(g))
                n_loop = n - 1
            else:
                n_loop = n
            for _ in range(n_loop):
                if trigger_mode == "krw":
                    g = g - trigger_krw
                else:
                    g = g * (1 - trigger_pct / 100)
                grid_prices.append(round_price(g))

        # 체결시각을 차수 순서대로 증가시켜 기록 → 체결내역이 1차(가장 오래됨, 아래)
        # → 고차수(최신, 위) 순으로 정렬되게 한다. (전부 같은 초로 저장하면 순서가 뒤집혀 보임)
        from datetime import timedelta
        from utils.time_utils import now_kst
        base  = now_kst()
        total = len(grid_prices)

        done = 0
        for idx, grid_price in enumerate(grid_prices):
            quantity = calc_quantity(self._current_order_amount, grid_price)
            if quantity <= 0:
                break
            self._current_round += 1
            virt_oid = f"virt-{self._symbol}-r{self._current_round}-{int(time.time())}"
            ts = (base - timedelta(seconds=(total - 1 - idx))).strftime("%Y-%m-%d %H:%M:%S")
            save_catchup_order(
                self._symbol, virt_oid, "buy",
                grid_price=float(grid_price),
                filled_price=float(grid_price),
                quantity=quantity,
                amount=round(float(grid_price) * quantity, 2),
                round_no=self._current_round,
                filled_at=ts,
            )
            done += 1

        if done > 0:
            last_grid = grid_prices[done - 1]
            self._reference_price = float(last_grid)
            upsert_state(self._symbol,
                         reference_price=self._reference_price,
                         current_round=self._current_round)
            _log.info("가상 캐치업 완료: %s %d회, 새 기준가=%s, 차수=%d",
                      self._symbol, done, self._reference_price, self._current_round)
            self._notify("virtual_catchup", count=done, gap=gap,
                         from_price=original_ref, current_price=current_price)
