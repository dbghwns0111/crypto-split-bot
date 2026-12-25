# CryptoSplit — 프로젝트 컨텍스트

## 프로젝트 개요
- 빗썸 거래소에서 **BTC, ETH, XRP, USDT** (KRW 페어) 를 대상으로
  매직스플릿(분할매수/분할매도) 전략을 자동 실행하는 Python 봇
- 웹 대시보드(Flask)로 모바일/PC에서 설정 및 모니터링
- 텔레그램으로 매매 알림 수신 + 원격 명령어 제어

## 실행 흐름 (중요)
```
main.py 실행
  → DB 초기화 + 무결성 검사 + 시작 백업 1회
  → 시계 동기화 상태 확인 1회 (Linux timedatectl / Windows w32tm)
  → BotManager / Notifier / Scheduler / Flask / CmdHandler 초기화
  → Flask 웹서버 시작 (포트 5000), 봇은 중지 상태로 올라옴
  → 자동 재가동 판단 (auto_resume.py): 사용자가 켜두었던 종목만, 조건 충족 시 이전 상태로 재가동
    (cs-restart -n 이면 1회 건너뜀 / 6시간 넘게 꺼졌거나 재기동 반복·인터넷 미복구면 보류 알림)
  → APScheduler 자동 시작 (정각 현황 / 00시 결산 / 6h DB백업 / 3분 워치독)

사용자가 브라우저에서 접속 (Tailscale VPN 경유, 아래 "웹 대시보드" 참고)
  → 전략 탭에서 파라미터 확인 및 저장
  → 홈에서 [시작] 버튼 클릭 → 확인 팝업 → 봇 Thread 시작, 매매 가동

사용자가 홈에서 [중지] 버튼 클릭
  → 확인 팝업 → 봇 Thread 중지, 미체결 주문 취소
```

## 핵심 매매 방식
1초마다 현재가 조회 → 트리거 조건 판단 → 주문 실행
(미리 주문 올려두는 방식 X, 트리거 감지 후 즉시 주문 방식 O)

### 트리거 모드 (2가지)
- **pct 모드**: 기준가 대비 퍼센트 변동으로 트리거 계산
- **krw 모드**: 고정 금액 단위로 트리거 계산 (현재 기본 모드)

### 매수 조건
- pct: 현재가 ≤ 기준가 × (1 - trigger_pct%) 이면 매수
- krw: 현재가 ≤ 기준가 − trigger_krw 이면 매수

### 매도 조건
- pct: 현재가 ≥ 기준가 × (1 + trigger_pct_sell% + 0.08%) 이면 매도
- krw: 현재가 ≥ 기준가 + trigger_krw_sell 이면 매도
(수수료 0.04% × 2회 반영, 반드시 수익이 나는 가격에만 매도 — 이 매도 여유폭
`sell_extra_pct`는 트리거 계산용 고정 설정값으로, 아래 손익 계산용
`exchange.fee_rate`(실시간 조정 가능)와는 별개다)

### 매수/매도 간격 독립 설정
- `trigger_krw_sell`/`trigger_pct_sell`을 매수(`trigger_krw`/`trigger_pct`)와 별도로
  설정 가능 — 예: 기준가 10,000원에서 매수간격 100원/매도간격 200원이면 매수트리거
  9,900원, 매도트리거 10,200원
- 두 값 모두 캐치업(재시작 시 갭 채우기)에는 영향 없음 — 캐치업은 항상 매수
  간격만 사용(매도가 발생하지 않는 로직이므로)
- 매도 간격 미설정/0이면 매수 간격과 동일하게 적용(기존 대칭 동작과 100%
  호환) — pct 모드에서 매수 간격은 ATR 기반으로 동적 조정되는데
  (`strategy/volatility.py`), 매도 간격을 비워두면 이 동적값을 그대로 따라가고
  명시적으로 설정하면 고정값으로 동작함

### 체결 후 처리
- 매수 체결: 차수 +1, 기준가 = 매수 체결가
- 매도 체결: 차수 -1, 기준가 = 매도 체결가
- 최대 차수 도달 시: 매수 중단, 매도만 유지, 텔레그램 알림
- 미체결 주문 300초 초과 시: 자동 취소 → 부분 체결 여부 확인 후 재주문

### 서킷브레이커
- `circuit_breaker_pct`% 이상 급변이 `circuit_breaker_window`초 내 발생 시 매수 자동 중단
- 300초 후 자동 해제 (또는 봇 재시작 시 해제)

### 자동 시작가 트레일링 (래칫, 선택 기능)
- 배경: 0차(무포지션) 상태의 매수 조건은 "현재가 ≤ 시작가"뿐이라, 가격이
  시작가 위로 올라간 채 안 내려오면 봇이 영원히 대기만 함(현물이라 숏
  불가 — 그 상승분 자체는 취할 수 없음). 매도로 0차에 복귀할 때마다
  기준가는 리셋되고 오래된 고정 `start_price`로 재초기화되는 구조라 급등
  후 반복적으로 재발함
- 심볼별 `auto_rebase_enabled: true`로 켜면(기본 false), 0차이고 현재가가
  시작가보다 위일 때 `auto_rebase_interval_minutes`(기본 30분, 전역 설정)
  주기마다 조건을 재확인해 **정확히 매수 간격 1칸만큼만** 시작가·기준가를
  올림(`strategy/magic_split.py::_maybe_auto_rebase`) — 한 번에 관측된
  고점까지 몰아서 올리지 않는 래칫 방식이라, 반짝 급등 후 바로 급락해도
  노출되는 손해가 "경과한 주기 수 × 간격" 이하로 제한됨
- 포지션이 없는 0차에서만 개입하므로 자금 리스크 없음, 1차 이상 진행
  중인 그리드의 매수/매도 판단에는 전혀 영향 없음. 켜져 있어도 가동 중
  즉시 반영(재시작 불필요), 텔레그램 알림 발송(`send_auto_rebase`)

### 캐치업 / 가상 캐치업
- 봇 재시작 후 현재가와 시작가 사이에 갭이 있으면 캐치업 매수 실행
  - **실제 캐치업**: 갭 레벨 수만큼 실제 매수 주문 연속 실행
  - **가상 캐치업**: 실제 매수 없이 차수 기록만 생성 (virtual_catchup=true)

## 사용자 설정 가능 항목 (전략 탭에서 변경)
- 트리거 모드 (pct / krw)
- 트리거 간격 (기본: krw=15,000원 / pct=0.5%) — 가동 중에도 즉시 반영(재시작 불필요)
- 매도 간격 (선택, 미설정 시 매수 간격과 동일) — 매수/매도를 독립적으로 설정 가능,
  가동 중에도 즉시 반영(재시작 불필요)
- 최대 차수 (기본값: 50차) — 가동 중에도 즉시 반영(재시작 불필요)
- 1회 주문금액 (기본값: 10,000원) — 가동 중에도 즉시 반영(재시작 불필요)
- 시작가 (수동 입력 가능)
  - **차수 0(매수 전)**: 저장 즉시 반영(재시작 불필요) — 기준가도 함께 갱신
  - **차수 > 0(매수 진행 중)**: 즉시 반영 안 됨. 이미 실제 매수된 차수 뒤에
    새 시작가 그리드를 안전하게 이어붙일 방법이 없어서(차수-가격 역전 또는
    실제 원가 왜곡) 저장한 값은 DB에만 예약되고 다음에 전량 매도돼 0차로
    복귀했을 때 적용됨. 지금 바로 반영하고 싶으면 전략 탭의 **"시작가
    재조정"** 버튼(중단→저장→초기화→가상/실제 캐치업 재시작을 한 번에 진행)
    사용
- 자동 시작가 트레일링 사용 여부 (기본값: 꺼짐) — 가동 중에도 즉시 반영
  (재시작 불필요). 판단 주기(분)는 설정 탭에서 전역으로 조정 (기본 30분)

## 기술 스택
- 언어: Python
- 거래소 API: python-bithumb (BithumbClient 래퍼)
- 웹: Flask + Bootstrap 5 ("코인 친구" 디자인 시스템 — 버터 옐로 바탕·둥근 카드·금색 포인트·마스코트,
  제목/숫자 Jua + 본문 Pretendard 로컬 번들, 라이트/다크 테마, 반응형, 모바일 최적화. 2026-11-21 개편)
- DB: SQLite (WAL 모드, 자동 백업)
- 알림: 텔레그램 Bot API (큐 기반 비동기, rate-limit 처리)
- 스케줄러: APScheduler (BackgroundScheduler)
- 실행환경: **집 홈서버 미니PC (Ubuntu Linux, 호스트명 `home-server`)**에서 **Docker 컨테이너**
  (`docker-compose.yml`, 컨테이너명 `cryptosplit`, 이미지 `python:3.14-slim` 기반)로 24시간 상시 구동한다.
  2026-11-15에 systemd 서비스(`cryptosplit.service`, `.venv`)에서 전환했다. systemd 방식은
  `install_service.sh`로 되돌릴 수 있는 예비 수단으로 남겨 두었다 (2026-11-08 홈서버 이전).
  이전에는 Windows Server 2012 R2 클라우드PC("몽클라우드" 임대)에서 돌았다 —
  아래 문서 중 "클라우드PC"/Windows 관련 서술은 그 시절 배경 기록이다.
- 개발환경: 미니PC에서 직접 수정 → GitHub 커밋/push (다른 PC에서 수정했다면 미니PC에서 pull)

## 폴더 구조
```
crypto-split-bot/
├── .env                       # API 키, 텔레그램 토큰 (git 제외)
├── .env.example
├── .gitignore
├── requirements.txt
├── Dockerfile                 # 실행 환경 이미지 (파이썬+의존성만, 코드는 바인드 마운트)
├── docker-compose.yml         # 운영 컨테이너 정의 (host 네트워크, 프로젝트 폴더 마운트)
├── .dockerignore
├── install_service.sh         # (예비) systemd 서비스 설치 (sudo, .venv 생성 포함)
├── uninstall_service.sh       # systemd 서비스 제거 (sudo)
├── scripts/docker_host_setup.sh  # Docker 호스트 1회 설정 (live-restore, needrestart 제외)
├── scripts/cs_aliases.sh      # 운영 단축 명령어 (~/.bash_aliases 에서 source, 목록: `cs`)
├── scripts/bot_status.py      # 터미널 자동매매 현황 (cs-status)
├── CLAUDE.md
├── main.py                    # 진입점
├── bot_manager.py             # 봇 생명주기 관리 (start/stop/reset/health)
├── config/
│   ├── __init__.py
│   ├── settings.default.yaml  # 기본 설정 템플릿
│   ├── settings.yaml          # 실제 운영 설정 (git 제외)
│   └── loader.py              # 싱글턴 설정 로더 + .env 주입
├── exchange/
│   ├── __init__.py
│   ├── base.py
│   ├── bithumb_client.py      # 빗썸 API 래퍼 (주문/잔고/현재가)
│   └── retry.py               # API 재시도 데코레이터
├── strategy/
│   ├── __init__.py
│   ├── magic_split.py         # 핵심 매매 전략 로직 ★변경 최소화
│   ├── trigger.py             # 트리거 가격 계산 (pct/krw)
│   ├── circuit_breaker.py     # 급락 감지 서킷브레이커
│   └── volatility.py          # 변동성 계산
├── order/
│   ├── __init__.py
│   ├── executor.py
│   ├── tracker.py
│   └── canceller.py
├── portfolio/
│   ├── __init__.py
│   ├── balance.py
│   └── position.py
├── database/
│   ├── __init__.py
│   ├── connection.py          # DB 연결 + backup_database() + check_integrity()
│   ├── models.py              # DDL + 마이그레이션
│   ├── order_repo.py          # 주문 CRUD
│   ├── state_repo.py          # bot_state 읽기/쓰기
│   ├── pnl_repo.py            # 손익 집계
│   └── auth_repo.py           # 로그인 브루트포스 방어 상태 영속화
├── notification/
│   ├── __init__.py
│   ├── telegram.py            # 큐 기반 비동기 발송 (TelegramNotifier)
│   ├── message_builder.py     # 메시지 포맷 함수 모음 (순수 함수)
│   ├── scheduler.py           # APScheduler 잡 (현황/결산/백업/워치독/시계동기화)
│   └── telegram_handler.py    # 텔레그램 명령어 수신 (long-polling)
├── web/
│   ├── __init__.py
│   ├── app.py
│   ├── auth.py                # 접근 보안 (로그인/CSRF/화이트리스트/재인증/브루트포스)
│   ├── routes/
│   │   ├── __init__.py
│   │   ├── dashboard.py       # 페이지 라우트
│   │   └── api.py             # REST API 엔드포인트
│   ├── templates/
│   │   ├── base.html
│   │   └── dashboard.html
│   └── static/
│       ├── css/style.css
│       ├── manifest.json      # PWA 매니페스트 (홈화면 바로가기 아이콘)
│       ├── vendor/            # Bootstrap 5.3.3 로컬 번들 (CDN 의존 제거)
│       ├── images/            # icon-192/512, icon-maskable-512,
│       │                      # apple-touch-icon, favicon-32, logo-64, coins/*.svg
│       ├── fonts/             # pretendard/(본문), jua/(제목·숫자, KS X 1001 서브셋 + OFL)
│       └── js/
│           ├── dashboard.js
│           ├── capslock.js       # 비밀번호 칸 Caps Lock 안내 (로그인/대시보드 공용)
│           └── chart.umd.min.js  # Chart.js v4.4.1 로컬 번들
├── utils/
│   ├── __init__.py
│   ├── logger.py
│   ├── time_utils.py
│   ├── time_sync.py           # OS 시계 동기화 (Linux: timedatectl 상태 확인 / Windows: w32tm)
│   ├── ntp_clock.py           # NTP 기준 시각 유지 (API 타임스탬프를 OS 시계와 분리)
│   ├── healthcheck.py         # 외부 생존 감시 ping (healthchecks.io)
│   └── math_utils.py
├── tests/
│   ├── __init__.py
│   └── test_stage1~11.py
└── data/
    ├── cryptosplit.db         # SQLite DB
    └── backups/               # 자동 백업 파일 (최대 14개)
```

## settings.yaml 구조
```yaml
exchange:
  name: bithumb
  membership: 화이트       # 화이트/일반 (포인트 적립률에 영향)
  fee_rate: 0.04           # 거래 수수료율(%) — 이벤트 등으로 일시 변경 시 조정, 설정 탭에서도 가능

pairs:
  ETH:
    ticker: KRW-ETH
    enabled: true
    capital: 2500000
    order_amount: 10000
    max_rounds: 50
    trigger_pct: 0.5
    trigger_mode: krw       # pct | krw
    trigger_krw: 15000.0
    trigger_pct_sell: 0.5      # 매도 전용(선택). 미설정/0이면 trigger_pct와 동일
    trigger_krw_sell: 15000.0  # 매도 전용(선택). 미설정/0이면 trigger_krw와 동일
    auto_rebase_enabled: false # 자동 시작가 트레일링(래칫) 사용 여부, 기본 꺼짐
  USDT:
    ticker: KRW-USDT
    enabled: true
    capital: 2500000
    order_amount: 10000
    max_rounds: 50
    trigger_pct: 0.5
    trigger_mode: krw
    trigger_krw: 10.0
  # BTC, XRP 동일 구조

strategy:
  trigger_min_pct: 0.3
  trigger_max_pct: 1.0
  sell_extra_pct: 0.08      # 수수료 커버 추가 매도 여유 (%)
  circuit_breaker_pct: 5.0  # 급변 감지 임계값 (%)
  circuit_breaker_window: 300
  order_timeout: 300        # 미체결 자동취소 시간 (초)
  price_poll_interval: 1    # 현재가 조회 주기 (초)
  catchup_max: 10           # 캐치업 최대 실행 횟수
  auto_rebase_interval_minutes: 30  # 자동 시작가 트레일링 판단 주기 (분)

database:
  path: data/cryptosplit.db

telegram:
  enabled: true

web:
  host: 0.0.0.0
  port: 5000

logging:
  level: INFO
  dir: logs
  max_bytes: 10485760
  backup_count: 5

report:
  hour: 0
  minute: 0
  hourly_interval_hours: 1  # 정각 현황 알림 간격(시간, 0시는 항상 제외) — 설정 탭에서 즉시 반영(재시작 불필요)
  hourly_enabled: true      # 정각 현황 알림 사용 여부 — 설정 탭 토글로 즉시 반영(재시작 불필요)

system:
  ntp_clock_enabled: true       # API 타임스탬프를 NTP 기준으로 자체 보정 (아래 "시계 오차 대응" 참고)
  ntp_refresh_interval_sec: 60  # NTP 기준 시각 재측정 주기 (초)
  time_sync_interval_hours: 6  # 설정 탭에서 즉시 반영(재시작 불필요)
  db_backup_interval_hours: 6
  db_backup_keep: 14
  watchdog_interval_min: 3
  healthcheck_interval_min: 1   # 외부 생존 감시 ping 주기(분), .env HEALTHCHECK_URL 있을 때만
  offsite_backup_enabled: true  # 매일 DB 압축본을 텔레그램 채팅으로 전송(외부 보관)
  offsite_backup_hour: 4
  offsite_backup_minute: 30
  orphan_check_interval_min: 10 # 빗썸에 남은 봇 주문 점검 주기(분)
  auto_resume_enabled: true     # 서버 재기동 시 사용자가 켜둔 종목 자동 재가동
  auto_resume_max_down_hours: 6 # 이보다 오래 꺼져 있었으면 재가동 대신 알림만
```

## DB 테이블
### orders
- id, symbol, order_id(UNIQUE), side(buy/sell)
- price, quantity, amount, status(open/filled/cancelled)
- round_no, filled_price, filled_at, is_catchup
- created_at, updated_at

### bot_state
- symbol (PK), reference_price, start_price, current_round
- is_running, circuit_breaker_on, cb_until, updated_at
- desired_running — 사용자가 켜둔 상태(자동 재가동 대상). 사용자의 시작에서 1, 중지·초기화에서 0이 된다.
  프로세스 종료(`BotManager.shutdown_all`)로는 바뀌지 않는다. is_running은 종료 때 0이 되므로
  재기동 후에는 "사용자가 껐는지, 서버가 꺼졌는지"를 이 값으로만 구분한다.

### daily_pnl
- id, date, symbol(UNIQUE per date)
- realized_pnl, trade_count, fee_total, point_total

### manual_avg_prices
- symbol (PK), avg_buy_price, updated_at
  (봇 매매 이력 없는 코인에 수동 평균매수가 입력용)

### asset_snapshots
- date (PK), total_assets, krw, holdings(JSON), created_at
  (일별 보유자산 스냅샷 — 매일 23:59 자동 기록(notification/scheduler.py::
  _job_asset_snapshot) + 스케줄러 시작 시 1회 즉시 기록. 실현손익만으로는
  보유 코인 평가금액 등락(미실현 손익)이 반영되지 않아, 원금이 실제로 얼마나
  늘고 줄었는지 보려면 이 총자산 추이를 봐야 함)

### login_attempts
- ip (PK), fail_count, window_start, locked_until, updated_at
  (웹 로그인 브루트포스 방어 — 앱 재시작 후에도 잠금 상태 유지)

### membership_history
- effective_date (PK), membership
  (멤버십 등급 변경 이력 — 설정 탭에서 등급을 바꾸면 저장 시점과 무관하게
  항상 "이번 달 1일"을 effective_date로 기록(사실상 월 단위 이력). 사용자가
  월초 등급 변경을 깜빡하고 월 중순에야 저장해도 그 달 1일~저장일 거래가
  새 등급으로 소급 적용되도록 하기 위함. 손익 재계산 시 "현재" 등급을 과거
  전체에 소급 적용하지 않고 거래 체결월 기준으로 그 시점 등급을 조회하기
  위함. 최초 실행 시 이력이 비어 있으면 그 시점의 설정값을 과거 전체
  기본값(effective_date='2000-01-01')으로 1건 자동 기록함 — 이 기능 도입
  이전 과거는 정확한 이력이 없어 최선으로 근사)

### fee_rate_history
- effective_date (PK), fee_rate
  (거래 수수료율 변경 이력 — 빗썸 API 거래 수수료 무료 이벤트처럼 한시적으로
  요율이 바뀌는 경우를 위함. membership_history와 동일한 소급 재계산 방지
  목적이지만, 멤버십처럼 매월 1일 단위가 아니라 저장한(또는 지정한) 정확한
  날짜부터 적용되도록 기록한다 — 이벤트는 월 경계와 무관하게 임의의 날짜에
  시작/종료되기 때문. 최초 실행 시 이력이 비어 있으면 그 시점의 설정값을
  과거 전체 기본값(effective_date='2000-01-01')으로 1건 자동 기록함)

## 텔레그램 알림 항목
- 봇 시작 / 재시작 / 중지
- 서버 재기동 후 자동 재가동 결과 / 자동 재가동 보류(사유 포함)
- 매수 체결 / 매도 체결 (차수/수익 포함)
- 최대 차수 도달 (매수 중단)
- 매도 코인 부족 — 매도 보류 (수동 매도 주문이 코인을 묶은 경우 등, 상황 지속 중 1회)
- 남은 봇 주문 정리 (10분 점검에서 봇이 추적하지 않는 봇 주문을 찾아 취소한 결과)
- 미체결 자동취소 + 재주문 안내
- 부분 체결 정산 (타임아웃 취소 시 부분체결 분 처리 결과)
- 캐치업 / 가상 캐치업 완료
- 자동 시작가 트레일링(래칫) 발동 (심볼별, 변경 전→후 시작가 표시)
- 전략 탭 설정 변경 (트리거/최대차수/주문금액/시작가, 심볼별, 변경 전→후 값 표시)
- 설정 탭 설정 변경 (변경 전→후 값 표시. API키/텔레그램/비밀번호 등 민감정보는
  항목명만 표시하고 값은 비공개)
- API 오류 (봇 루프 연속 10회 실패 시 1회, 장애가 이어지면 1시간마다 1회) / API 복구 (오류 알림 후 정상화 시 1회)
- 봇 워치독 자동 복구 / 복구 실패 (3분마다 점검)
- DB 백업 실패 경고 (성공은 무알림) — 매일 04:30 외부 백업 파일(.db.gz)은 무음으로 전송
- 시간 동기화 결과 (주기 동기화는 실패 시에만 발송)
- 시계 오차 자동 보정 (OS 시계 오차 5초 초과 시, 최대 1시간에 1회 — "시계 오차 대응" 참고)

- 정각 가동 현황 리포트 (running 봇만 표시, 기본 매시간(0시 제외) — 설정 탭에서
  간격(시간) 조정 및 사용 여부(토글) 설정 가능)
- 일일 결산 리포트 (00:00, 전날 기준)

## 서버 재기동 후 자동 재가동 — 2026-11-15 (`auto_resume.py`)
정전·인터넷 장애·크래시·자동 업데이트·`cs-restart`로 프로세스가 다시 뜨면, **사용자가 켜두었던 종목**
(`bot_state.desired_running=1`)만 `fresh=False`(= `/resumeall`과 같은 동작)로 다시 가동한다.
- 판단 재료는 main.py가 스케줄러 시작 **전에** 읽는다. `data/.last_alive`(1분 잡 + 정상 종료 직전 갱신)로
  중단 시간을 구하고, `data/.no_auto_resume`(`cs-restart -n`이 만듦)은 1회 소비한다.
- 보류(재가동하지 않고 텔레그램 알림만): `-n` 옵션 / 중단 시간을 모름 / `auto_resume_max_down_hours`(기본 6) 초과 /
  30분 안에 3회 이상 재기동(크래시 반복 의심, `data/.auto_resume_history`) / 빗썸 시세 조회가 10분간 실패.
- 인터넷 대기 중에도 웹·텔레그램이 바로 뜨도록 별도 스레드(`start_in_background`)에서 실행한다.
- 꺼져 있던 동안 가격이 내려갔으면 실제 캐치업 매수가 나간다(`/resumeall`과 같음).
- `cs-restart [-n]`, `cs-start [-n]`, `cs-rebuild [-n]`: `-n`(`--no-resume`)이면 이번 기동만 재가동하지 않는다.
- 테스트는 `tests/conftest.py`가 이 표식 파일들을 임시 폴더로 돌린다(실제 `data/`를 건드리면 중단 시간 판단이 틀어진다).

## Docker 실행 구조 — 2026-11-15
- **이미지 = 실행 환경만**(python:3.14-slim + tzdata + requirements). 코드는 이미지에 굽지 않는다.
  `docker-compose.yml`이 프로젝트 폴더 전체를 `/app`에 바인드 마운트한다. 이유는 두 가지다.
  ① 코드를 고친 뒤 `cs-restart`만 하면 반영된다(재빌드 불필요). ② 웹 설정 탭이 `.env`를
  python-dotenv `set_key`(임시파일 → rename)로 다시 쓰는데, 파일 하나만 마운트하면 rename이 EBUSY로
  실패한다. 폴더 통째 마운트로 이를 피한다. **파일 단위 마운트로 바꾸지 말 것.**
- `network_mode: host`: 웹이 지금처럼 호스트 5000 포트를 쓰고, ufw(tailscale0에서만 허용)가 그대로 적용된다.
  접속자 IP도 실제 Tailscale IP로 보여 화이트리스트가 동작한다. **`ports:` 게시로 바꾸지 말 것** —
  Docker가 iptables를 직접 열어 ufw를 우회하므로 집 LAN 전체에 노출된다.
- `stop_grace_period: 60s`: docker 기본 10초로는 봇 중지 + 미체결 "취소 확정"이 끝나지 않는다.
- `restart: unless-stopped`: 비정상 종료 시 재시작하고, 부팅 시 자동으로 뜬다. 자동매매는 여전히 수동 시작이다.
- UID/GID 1000(호스트 사용자)으로 실행해 `data/`·`logs/`·설정 파일 소유자가 바뀌지 않는다.
- 단일 인스턴스 잠금 `data/cryptosplit.lock`은 호스트와 공유된다. systemd 서비스와 컨테이너가 동시에
  떠도 두 번째는 즉시 종료된다(실제로 확인함).
- 컨테이너엔 `timedatectl`이 없다. `CRYPTOSPLIT_IN_DOCKER=1`이면 `time_sync._check_via_ntp()`가 NTP 시각과
  직접 비교한다(오차 5초 이내면 정상). 시계 자체는 호스트 커널 것이라 호스트 timesyncd가 맞춘다.
- `scripts/docker_host_setup.sh`(sudo, 1회)가 Docker `live-restore`를 켜고 needrestart에서 docker·containerd를
  뺀다. Docker 데몬이 재시작돼도 컨테이너가 재시작되지 않게 하기 위함이다(06:15 정지 사고와 같은 문제).
- `requirements.txt`가 바뀌면 `cs-rebuild`(= `docker compose up -d --build`).
- asset-dashboard(별도 프로젝트)가 `~/crypto-split-bot/data`를 읽기 전용으로 마운트한다. **data/ 경로를 옮기지 말 것.**

## 외부 생존 감시 (healthchecks.io) — 2026-11-08
홈서버라 정전·인터넷 장애·프로세스 사망이 나면 봇이 스스로 알릴 수 없다. 그래서
반대로 **"살아 있음" 신호를 외부로 보내고, 신호가 끊기면 외부 서비스가 알리는**
dead-man's switch 방식을 쓴다.
- `.env`의 `HEALTHCHECK_URL`(예: `https://hc-ping.com/<uuid>`)이 있을 때만 동작한다.
  `config/loader.py`가 이 값을 `cfg["system"]["healthcheck_url"]`로 주입한다.
- `notification/scheduler.py::_job_healthcheck`가 `healthcheck_interval_min`(기본 1분)마다
  `utils/healthcheck.py::ping()`을 호출한다. 본문에는 가동/중지 종목을 담는다.
  - 가동 중이어야 할 봇의 스레드가 죽어 있으면 `/fail`로 보내 즉시 알림을 받는다.
  - 매매를 꺼둔 상태(전 종목 중지)는 정상으로 본다.
- 프로세스가 시작될 때 `/start`를 보낸다. 정상 종료 때는 아무것도 보내지 않는다 — 재시작이
  grace 안에 끝나면 알림이 나가지 않게 하기 위함이다.
- 알림 채널(텔레그램 등)은 healthchecks.io 쪽 Integrations에서 설정한다. 봇의 텔레그램
  코드와는 무관하다(서버가 죽어도 알림이 가야 하므로).

## 외부 DB 백업 (텔레그램) — 2026-11-08
`data/backups/`(6시간마다, 14개)는 같은 SSD에 있어 디스크 고장·도난 시 원본과 함께 사라진다.
그래서 `notification/scheduler.py::_job_offsite_backup`이 **매일 04:30** DB 스냅샷을 만들어
gzip 압축한 뒤(8MB → 약 1.5MB) `TelegramNotifier.send_document()`로 봇 채팅에 **무음 전송**한다.
- 스냅샷은 `backup_database()`(WAL-safe)로 임시 폴더에 만든다. 로컬 백업 개수에는 영향이 없다.
- 실패할 때만 `send_db_backup_alert` 경고를 보낸다.
- Bot API 업로드 한도는 50MB다. 압축본이 이를 넘으면 실패 경고가 나가므로, 그때는 rclone(구글드라이브) 등으로 전환할 것.
- 복구: 채팅에서 파일 다운로드 → `gunzip cryptosplit_*.db.gz` → 서비스 중지 → `data/` 의 `cryptosplit.db*`
  (wal/shm 포함)를 치우고 복구본을 `data/cryptosplit.db`로 둔 뒤 서비스를 시작한다.

## 텔레그램 메시지 포맷 (2026-09-19 개편)

모든 알림과 명령어 응답은 `notification/message_builder.py`의 **`card()` 하나를
통과**한다. 새 알림을 추가할 때도 반드시 `card()`를 쓸 것.

```
<b>{이모지} {제목}</b>     ← 볼드 한 줄. 이모지는 여기 하나만
{부제}                     ← 선택 (총계·요약)
<pre>{본문}</pre>          ← 숫자는 전부 여기. 고정폭 정렬
{꼬리말}                   ← 선택 (안내 문구, 색 이모지 줄)
```

### 반드시 지킬 것
- **`parse_mode="HTML"`로 전송한다**(`telegram.py`). 그래서 **동적 값에
  이스케이프가 빠지면 텔레그램이 400을 반환하고 메시지가 유실된다.**
  `card()`가 받는 모든 값을 `_esc()`에 통과시키므로, **이 모듈 밖에서 HTML
  태그를 직접 만들어 넘기면 안 된다.** 태그는 `card()`만 붙인다.
- 그래도 400이 나면 `telegram.py`/`telegram_handler.py`가 **태그를 벗겨 평문으로
  1회 재전송**한다(`_strip_html`). 포맷 버그 하나로 체결 알림이 통째로 사라지는
  것을 막는 안전망이라 제거하지 말 것.
- **`<pre>` 안에는 이모지를 넣지 말 것.** 이모지 폭이 플랫폼마다 1~2칸을 오가서
  정렬이 깨진다. 색 이모지가 필요한 줄(대기 트리거 등)은 `<pre>` 밖 평문으로.
- **공백으로 열을 맞추려 하지 말 것.** 텔레그램 기본 폰트는 비례폭이라 `<pre>`
  밖에서는 어떤 패딩도 정렬되지 않는다. 한글은 2칸이므로 `_w()`로 폭을 센다.
- **안드로이드는 `<pre>` 안 한글을 2칸이 아니라 약 1.5칸으로 그린다**(2026-12-25 실측).
  그래서 숫자보다 앞에 오는 한글 글자 수를 모든 줄에서 같게 둔다 — 체결 알림은
  `fill_rows()`(라벨 4글자 통일), 현황표는 열 설명을 표 밖에 두고 한글은 줄 끝에만.
  구분선은 `─`가 넓게 그려져 줄바꿈되므로 `rule()`의 ASCII `-`를 쓴다.
- `<pre>` 각 줄은 **표시 폭 36칸 이하**를 목표로 한다(모바일 가로 스크롤 방지).
  길이를 예측할 수 없는 자유 문장은 `<pre>`가 아니라 `foot`으로 보낸다.

### 색 규칙 — 웹 `style.css`와 동일한 의미 (2026-11-21, 한국 증권앱 관례로 변경)
| 의미 | 웹 토큰 / 클래스 | 텔레그램 |
|---|---|---|
| 매수 · 매수 트리거 | `--cs-buy` `.cs-buy` (빨강) | 🔴 `ICON_BUY` |
| 매도 · 매도 트리거 | `--cs-sell` `.cs-sell` (파랑) | 🔵 `ICON_SELL` |
| 수익 / 손실 | `--cs-profit` `.cs-positive` (빨강) / `--cs-loss` `.cs-negative` (파랑) | — |
| 가동중 | `--cs-run` `.cs-badge-running` (초록) | 🟢 `ICON_RUNNING` |
| 중지 | `.cs-badge-stopped` muted | ⚪ `ICON_STOPPED` |

**빨강·파랑은 "방향과 손익" 전용, 초록·회색은 "가동 상태" 전용, 금색(`--cs-gold`)은
브랜드(주요 버튼·선택 상태·차수 링)** 이다. `_colorClass()`는 손익용(`.cs-positive`/
`.cs-negative`)이므로 매수/매도 표시에 쓰지 말고 `.cs-buy`/`.cs-sell`을 쓸 것.
경고류(⚠️ 🛑 🚨 ⏰ 🔧)는 색이 아니라 **모양**으로 구분한다. 이 매핑을 바꾸려면 웹 CSS도 함께 바꿀 것.

### 공용 렌더러
`/status`(명령)와 정각 현황 알림은 **같은 `status_table()`/`trigger_lines()`를
공유**한다 — 같은 봇이 두 가지 양식으로 말하지 않게 하기 위함. 개편 전에는
`telegram_handler.py`가 자기만의 구분선·라벨 간격을 따로 갖고 있었다.

## 텔레그램 명령어
채팅 입력창의 **메뉴 버튼**에 아래 목록이 뜬다. `telegram_handler.py::BOT_COMMANDS`를 기동 때마다
`setMyCommands`로 등록한다. 명령을 추가·변경하면 `_dispatch`, `/help` 문구, `BOT_COMMANDS`를 함께 갱신할 것.
종목이 필요한 명령은 메뉴에서 누르면 인자 없이 전송되고, 핸들러가 "심볼을 지정하세요" 사용법을 안내한다.
```
/help          — 명령어 목록
/status        — 차수·트리거·손익 상세 현황
/balance       — 잔고 + 코인 평가금액
/start ETH     — ETH 새로 시작 (초기화)
/resume ETH    — ETH 재시작 (이전 상태 복원)
/stop ETH      — ETH 중지 + 미체결 취소
/report        — 오늘 결산 즉시 전송
/stopall       — 전체 봇 중지 + 미체결 취소
/resumeall     — 중지된 전체 봇 재시작 (상태 복원)
```

## 웹 대시보드
접속: `http://home-server:5000` (Tailscale MagicDNS) 또는 `http://<미니PC Tailscale IP 100.x.y.z>:5000`

> **외부 접속 방식 (2026-11-08, 홈서버 이전)**: **Tailscale**(WireGuard 기반 메시 VPN)로
> 미니PC·폰·PC를 묶어 그 안에서만 접속한다. 공유기 포트포워딩은 하지 않는다 — 대시보드가
> 거래소 API 키로 매매하는 봇을 제어하므로 공인 인터넷에 노출하지 않는다(DuckDNS +
> 포트포워딩 방식은 이 이유로 채택 안 함). 자세한 구성은 `docs/REMOTE_ACCESS.md`.
> - IP 화이트리스트(settings.yaml `web.auth.ip_whitelist`): `100.64.0.0/10`(Tailscale) + `127.0.0.1`
> - 방화벽(ufw): TCP 5000은 `tailscale0` 인터페이스에서만 허용
> - 새 기기: Tailscale 앱 설치 → 같은 계정으로 로그인하면 끝
> - 텔레그램 명령어(`telegram_handler.py`, long-polling)는 아웃바운드 연결만 쓰므로 VPN과 무관하게 동작
> - 과거(클라우드PC 시절)에는 몽클라우드가 인바운드 포트를 못 열고 Windows Server 2012 R2에서
>   Tailscale이 안 돌아 ZeroTier 1.6.6(`10.73.56.0/24`)을 썼다.

하단 네비 4탭 구조 — 각 탭이 하나의 작업(job)에 대응하도록 재설계됨
(2026-07-09 IA 재설계). 서브탭 없는 탭은 별도 표기 없음.

> **탭별 주소 (2026-10-27)**: `/home`, `/strategy`, `/trades`(요약), `/trades/fills|pnl|assets`,
> `/settings`. 화면은 여전히 **한 페이지(SPA)**이고 탭 전환 시 `history.pushState`로
> 주소만 바꾼다(재로딩 없음 — VPN 경유라 페이지 이동식(MPA)은 느려서 채택 안 함).
> 서버(`web/routes/dashboard.py`)는 이 경로들에 같은 `dashboard.html`을 주고,
> `dashboard.js`의 `_parseRoute()`가 주소를 읽어 탭을 연다. 뒤로가기는 `popstate`
> → `_applyRoute()`. `/`로 들어오면 예전처럼 sessionStorage의 마지막 탭을 복원한다
> (`manifest.json` `start_url: "/"` 유지). 탭/서브탭을 추가하면 `PAGES`/`TRADES_TABS`
> (JS)와 `_TRADES_TABS`·라우트(서버)를 함께 갱신할 것. 경로는 깊어질 수 있으므로
> 템플릿/JS의 URL은 반드시 `/`로 시작하는 절대경로나 `url_for`로 쓸 것.

### 홈 — 운영 현황 (모니터링 + 제어, 서브탭 없음)
- 상단 KPI 스트립: 오늘 매수금액 / 오늘 매도금액 / 오늘 총손익
- 전체 가동/중지 바 (ON 종목만 대상, 종목별 전체제어 ON/OFF 토글)
- 코인별 모니터링 카드: 현재가·기준가·시작가·차수 진행바·매수/매도 트리거
  (트리거 임박 게이지 포함)·미체결 주문·오늘 손익·[신규시작]/[이어서시작]/
  [초기화]/[자동매매 중지] 버튼(확인 팝업 후 실행)

### 전략 — 설정 (심볼별 탭)
- 전략 파라미터(트리거 방식/간격, 최대 차수, 1회 주문금액, 시작가) 확인 및 저장
  — 트리거/주문금액/최대차수는 가동 중에도 즉시 반영, 시작가는 차수 0일 때만
  즉시 반영(차수>0이면 "시작가 재조정" 버튼으로 중단→저장→초기화→재시작을
  한 번에 진행)
- 그리드 플래너(회차별 매수가/매도가 표)

### 손익 — 분석 + 내역 + 자산 (서브탭 4개)
1. **요약**: 총 매수/매도금액, 누적손익/수익률, 오늘·이번주 손익(전일/전주
   대비 비교), 일평균손익/일완료횟수/평균손익/총거래수, 일별 손익 차트,
   시간대별/요일별 평균손익 분포
2. **주문체결 내역**: 기간·코인 필터(프리셋 저장 가능) + CSV 내보내기
3. **실현손익 내역**: 차수별 실현손익, 누적 거래금액(가상 캐치업 매수는
   제외하고 집계) + CSV 내보내기
4. **보유자산**: 빗썸 보유 전체 자산 (KRW + 코인 평가액, 수동 평균매수가 입력),
   전일/전주 대비 + 일별 보유자산(원금) 변동 추이 차트(매일 23:59 자동 스냅샷)

체결/실현손익 두 서브탭은 필터바 공유(기간 퀵버튼/코인 선택/프리셋 저장,
삭제모드) — 기간 전체 삭제는 재인증(비밀번호 재확인) 필요.

### 설정 탭
- 접근 보안 (접속 비밀번호, IP 화이트리스트 — 단일 IP 또는 CIDR 표기 지원)
- API 키 / 텔레그램 설정 / 미체결 취소 시간 / 결산 시각
- 정각 현황 알림 사용 여부(토글) / 간격 / 시계 동기화 간격 (시간 단위, 1~23 —
  저장 즉시 반영, 재시작 불필요). 알림은 봇 가동 여부와 무관하게 항상 이
  간격대로 발송되므로, 전 종목이 매도 완료 등으로 매매가 멈춰 있을 때
  알림만 끄고 싶으면 이 토글 사용. 간격에 무관하게 00시 정각은 항상
  제외됨(00시 결산 리포트와 중복 방지)
- 텔레그램 테스트 메시지 발송

### 모든 저장 버튼의 공통 동작 (2026-09-19)
- 전략 탭/설정 탭의 **모든 저장 버튼은 확인 팝업을 거친다.** 팝업 본문에
  "무엇이 무엇으로 바뀌는지"를 `· 항목: 이전값 → 새값` 형태로 나열한다
  (`_confirmThen()` + `_changeLines()`).
- **변경된 값이 하나도 없으면 요청 자체를 보내지 않고** "변경된 항목이
  없습니다" 안내만 띄운다. 프론트는 `_diffStrat()`(전략) /
  `_collectSettings()`(설정)로, 서버는 `save_strategy_settings()` /
  `save_settings()`에서 각각 한 번 더 비교한다 — 어느 쪽이 먼저 걸러도
  **텔레그램 변경 알림은 나가지 않는다.** 같은 등급/수수료율을 다시 저장해도
  `membership_history`/`fee_rate_history`에 행이 쌓이지 않고, 같은 비밀번호
  재저장으로 다른 기기 세션이 끊기지도 않는다.
- API 키·토큰·비밀번호처럼 서버가 마스킹해서 내려주는 항목은 값 비교가
  불가능하므로 **입력칸에 값을 적었을 때만** 변경으로 본다(팝업에도 값을
  표시하지 않고 "기존 값 → 새 값"으로만 적는다). 새 설정 항목을 추가할 때는
  `dashboard.js`의 `SETTINGS_SPECS`에 한 줄만 등록하면 변경 판정·팝업 문구가
  자동으로 따라온다.

### 디자인 시스템 "코인 친구" (2026-11-21)
- 토큰은 `style.css` 맨 위 `:root`에 모여 있다. 다크는 `@media (prefers-color-scheme: dark)`
  (`:root:not([data-theme="light"])`)와 `:root[data-theme="dark"]` 두 곳에 같은 값을 둔다 —
  색을 바꿀 땐 두 블록을 함께 고칠 것.
- 테마 선택(자동/라이트/다크)은 설정 탭 "화면"에서 하고 이 기기의 `localStorage('cs-theme')`에만
  저장된다. `base.html`/`login.html` `<head>`의 인라인 스크립트가 첫 페인트 전에 `data-theme`과
  `theme-color`를 적용하고, `dashboard.js::_initTheme()`이 토글을 다룬다. 차트는 그릴 때 읽은
  색을 계속 쓰므로 테마가 바뀌면 `_recolorCharts()`가 지우고 다시 그린다.
- 홈 코인 카드: 코인 로고를 두른 **차수 링**(conic-gradient), 매수/매도 트리거 타일의 막대는
  매수가~매도가 구간에서 각 트리거에 얼마나 가까운지를 뜻한다. **0차이고 현재가 > 시작가**면
  트리거 타일 대신 마스코트가 첫 매수 조건을 안내한다(`_updateStratMonitorCard`).
- **홈 코인 카드 높이는 상태와 무관하게 고정**이다(폴링마다 카드가 늘었다 줄었다 하던 문제).
  미체결 주문은 매수/매도 타일 안의 고정 줄(`cs-trig-order`, 없으면 "대기 주문 없음"), 시작가·
  기준가·오늘 체결은 고정 3칸(`cs-strat-meta`), 포인트는 오늘 손익 아래 고정 자리, 0차 대기
  안내는 트리거 타일과 같은 칸(`cs-state-slot`)을 쓴다. 카드에 상태별로 생겼다 사라지는 줄을
  새로 넣지 말 것. 예외는 경고인 서킷브레이커 배너뿐이다.
- **하단 탭바**: `#cs-main`이 화면 끝까지 차지하고 떠 있는 탭바가 내용 위에 겹친다(바닥 여백
  `--cs-nav-space`). 아래로 스크롤하면 숨고 위로 올리거나 끝에 닿으면 다시 나온다
  (`_initNavAutoHide`).
- **PC 레이아웃(폭 1024px 이상, 자동)**: style.css 맨 끝 `@media (min-width: 1024px)` 블록.
  탭바가 왼쪽 사이드 메뉴로 바뀌고 각 탭이 PC용으로 재배치된다. 폰·태블릿(1024px 미만)은
  기본 배치 그대로다. 설정 토글은 없다(화면 폭으로만 결정).
  - 홈: 코인 카드 2칸, 1800px 이상 4칸(종목 4개라 한 줄에 하나만 남지 않게).
  - 전략: 왼쪽 440px 설정 폼 + 오른쪽 말풍선·그리드 플래너(`_initWideLayout`이 플래너를 자동으로 펼침).
  - 손익 요약: 총계 숫자 띠 → 오늘·이번 주·통계 → 큰 일별 차트 → 분포 차트 + 종목별.
    기간·코인 선택은 서브탭 줄 오른쪽 끝(absolute).
  - 설정: 줄 맞춤 격자(2단, 1800px 이상 3단), 섹션 = 제목 포함 카드 하나. 같은 줄에 높이가
    비슷한 섹션이 오도록 `:has(#고유입력칸id)`로 `order`를 준다 — 섹션을 추가하면 여기에도 등록할 것.
- 그리드 플래너는 현재 차수 줄을 금색으로 강조하고, 표를 열거나 종목을 바꿀 때 한 번만 그
  줄로 스크롤한다(`_plannerScrolledSym`, 3초 폴링 재렌더 때 위치를 빼앗지 않게).
- **그리드 플래너 재계산 조건**: 전략 탭은 3초마다 다시 그리지만, 플래너 표는 계산 조건(종목·
  입력값·현재 차수, `_plannerKey`)이 바뀔 때만 다시 받는다. 시작가가 비어 현재가 기준으로
  계산할 때만 30초마다 갱신(`PLANNER_LIVE_REFRESH_MS`). "계산 중…"은 처음 열거나 종목을 바꿀
  때만 보이고, 그 외에는 기존 표를 둔 채 바꿔 끼운다(예전엔 3초마다 표가 깜빡였다).
- **PC 한 화면 배치(폭 1024px 이상 + 높이 700px 이상)**: style.css의 `@media (min-width: 1024px)
  and (min-height: 700px)` 블록. 페이지 전체는 스크롤하지 않고 각 탭이 화면 높이를 나눠 채운다.
  세로로 긴 곳(코인 카드 목록·차수 목록·체결/손익 표·설정 카드)만 카드 안에서 스크롤하고,
  전략·설정의 저장 버튼은 카드 바닥에 고정(sticky)이다. 실현손익 요약과 손익 요약은 가로 숫자
  띠(한 줄), 체결·실현손익 필터바도 한 줄로 압축한다. 높이 700px 미만이면 페이지 스크롤로 둔다.
  - 격자 칸에 `overflow:hidden` 카드를 넣으면 줄 높이가 내용보다 작게 눌린다 → 목록에는
    `grid-auto-rows: max-content`, 남은 높이를 채울 목록에는 `align-self: stretch`를 줄 것.
  - 표 머리줄 고정(sticky th)은 `border-collapse: separate`와 표 영역 위쪽 여백 0이 전제다
    (collapse이거나 위쪽 여백이 있으면 스크롤할 때 머리줄 위로 내역이 비친다).
- **모바일 보정(폭 1023px 이하)**: 전략 종목 선택기와 손익 서브탭은 버튼이 폭을 나눠 가져
  360px 폰에서도 가로 스크롤이 없다. 손익 요약은 CSS `order`로 "오늘·이번 주 → 기간·코인
  선택("아래 항목 기준" 띠) → 선택 기간의 영향을 받는 항목" 순서로 보인다(템플릿 순서와 다름).
- **화면 점검 방법**: 가짜 데이터로는 실제 내역 수·긴 값·이력에서 생기는 문제가 안 보인다.
  운영 DB를 읽기 전용으로 복사해 실제 `create_app`에 가짜 봇/거래소로 붙여 띄우고(주문·알림
  없음), PC 여러 해상도(1920×930·1680×950·1536×750·1440×800·1366×700)와 폰(360·390·412)에서
  페이지 스크롤·가로 스크롤·겹침·표 머리줄 비침을 자동으로 재고 화면도 직접 볼 것.
- 마스코트(`images/icon-192.png`)는 홈 오늘 손익 말풍선, 전략 탭 계산 말풍선, 설정 헤더,
  0차 대기 카드, 로그인 화면에 쓴다. 문구는 의인화 없이 사실만 차분한 존댓말로 쓴다.
- Jua는 2,350자 서브셋이라 목록에 없는 한글은 Pretendard로 대체 표시된다. 글자를 늘리려면
  원본 TTF를 pyftsubset으로 다시 만들 것(라이선스: `fonts/jua/OFL.txt`).

### 모바일 대응 (2026-09-19)
- **당겨서 새로고침**: `#cs-main` 최상단에서 아래로 당기면 새로고침
  (`_initPullToRefresh()`). 홈화면 바로가기(standalone)로 띄우면 주소창이
  없어 새로고침 수단이 아예 없던 문제 해결. 탭 상태는 sessionStorage로 복원됨.
- **홈화면 아이콘**: `icon-192/512`, `icon-maskable-512`(안드로이드 adaptive용
  안전영역 확보), `apple-touch-icon`(180, iOS는 투명 미지원이라 흰 배경 합성),
  `favicon-32`를 `web/static/images/`에 두고 `base.html`/`login.html`/
  `manifest.json`에서 참조한다. **`<link rel="icon">`에 `sizes` 속성을 반드시
  붙일 것** — 없으면 크롬이 작은 파비콘으로 간주해 홈화면 바로가기에 기본
  아이콘을 쓴다(원래 증상). 아이콘은 `CryptoSplit.png`의 배경(옅은 체커보드)을
  테두리 flood fill로 제거해 생성했다.
- **탭 반응성**: 조작 요소 전체에 `touch-action: manipulation`(더블탭 확대
  대기 제거), 폰 폭에서 버튼 최소 높이 확보, 비동기 버튼은 `_busy()`로
  처리 중 잠금+스피너 표시. 자세한 배경은 아래 "클릭이 한 번에 안 먹던 문제" 참고.

## REST API (/api/...)
> 로그인 인증이 활성 상태(비밀번호 설정됨)면, 상태 변경(POST/PUT/PATCH/DELETE)
> 요청은 전부 `X-CSRF-Token` 헤더가 필요하다(불일치/누락 시 403). 프론트엔드는
> `_apiFetch()` 헬퍼가 자동으로 부여한다 — 새 상태변경 엔드포인트를 추가하면
> 프론트에서 반드시 이 헬퍼를 통해 호출할 것(직접 `fetch()` 쓰면 403 남).

```
GET  /api/status              → 전체 봇 상태 + 오늘 손익
GET  /api/portfolio           → KRW + 코인 잔고 스냅샷
GET  /api/market/prices       → BTC/ETH/XRP/USDT 현재가 (4초 캐시)
GET  /api/investment          → 심볼별 포지션 평가
GET  /api/pnl/today           → 오늘 손익 + 오늘 매수/매도 총액(홈 KPI 스트립용,
                                 가상 캐치업 매수 제외) + net_pnl
GET  /api/pnl/cumulative      → 누적 손익 (총 매수/매도금액은 실제 체결액 그대로,
                                 실현손익은 get_pnl_rounds() 차수별 합산 — 단순
                                 총매도-총매수가 아님. 시작가를 현재가보다 높게 잡아
                                 가상 캐치업이 잦은 경우 단순 차감식은 손익이
                                 과대계상되는 문제가 있어 교체함. fee/points 필드 포함)
GET  /api/pnl/daily?days=30   → 일별 손익 시계열 (차트용, days=0은 전체기간)
GET  /api/pnl/hourly?days=30  → 시간대별 평균손익
GET  /api/pnl/weekday?days=30 → 요일별 평균손익
GET  /api/pnl/stats?days=30   → 승률/프로핏팩터 등 성과 통계
GET  /api/strategy            → 심볼별 전략 파라미터 + 모니터링 (홈+전략 공용)
GET  /api/assets/exchange     → 빗썸 보유 자산 전체 현황
GET  /api/assets/history      → 일별 보유자산(원금) 변동 추이 (days=0은 전체기간,
                                 매일 23:59 자동 스냅샷)
GET  /api/bot/gap?symbol=ETH  → 재시작 전 캐치업 갭 미리보기
GET  /api/settings            → 현재 설정값 (API 키/화이트리스트 마스킹)
GET  /api/trades/fills        → 기간별 체결 주문 내역 (is_virtual: 가상 캐치업 매수 여부)
GET  /api/trades/pnl          → 기간별 차수별 실현손익 (buy_is_virtual, fee, points 포함 —
                                 포인트 적립률은 매도 체결일 기준 membership_history 조회값,
                                 "현재" 설정을 과거에 소급 적용하지 않음)

POST /api/bot/start           → 봇 시작 {symbol, fresh, virtual_catchup}
POST /api/bot/stop            → 봇 중지 + 미체결 취소 {symbol}
POST /api/bot/reset           → 차수/기준가만 리셋 (봇 시작 없음) {symbol}
POST /api/bot/stop_all        → 전체 봇 중지 {_reauth_password} — 재인증 필요
POST /api/bot/start_all       → 전체 봇 재시작 {_reauth_password} — 재인증 필요
POST /api/bot/bulk_enabled    → 종목별 전체제어 ON/OFF {symbol, enabled}
POST /api/strategy/settings   → 전략 설정 저장 (trigger_pct_sell/trigger_krw_sell로
                                 매도 간격 독립 설정, 미설정/0이면 매수와 동일 /
                                 auto_rebase_enabled로 자동 시작가 트레일링 온오프).
                                 가동 중이면 max_rounds/order_amount/trigger/
                                 auto_rebase_enabled는 즉시 반영, start_price는
                                 차수 0일 때만 즉시 반영(차수>0이면 DB 예약, 메시지로
                                 구분 안내)
POST /api/settings            → 시스템 설정 저장 (ip_whitelist는 IP 또는 CIDR
                                 형식 검증, 잘못된 형식이면 400 / hourly_interval_hours·
                                 time_sync_interval_hours는 1~23 범위 검증 후 스케줄러에
                                 즉시 반영, 재시작 불필요 / hourly_enabled로 정각 현황
                                 알림 자체를 켜고 끌 수 있음, 스케줄러 pause_job/
                                 resume_job으로 즉시 반영 / auto_rebase_interval_minutes는
                                 5~240 범위 검증 후 즉시 반영, 재시작 불필요 / fee_rate는
                                 0~1 범위 검증 후 fee_rate_history에 오늘 날짜로 기록,
                                 과거 손익 재계산에는 소급 적용 안 됨)
GET  /api/settings/fee-rate-history → 거래 수수료율 변경 이력 목록 (설정 탭 표시용)
POST /api/settings/telegram/test → 텔레그램 테스트 메시지
POST /api/assets/manual-price → 수동 평균매수가 저장

DELETE /api/trades/orders     → 주문 내역 삭제 (ids 지정 시 선택삭제, start/end
                                 기간 지정 시 {_reauth_password} 재인증 필요)
```

## 웹 접근 보안 (`web/auth.py`)
- **Caps Lock 안내** (`web/static/js/capslock.js`, 2026-09-19): 비밀번호 칸에
  포커스가 있을 때 Caps Lock이 켜져 있으면 칸 아래에 경고를 띄운다. 로그인
  화면·설정 탭(접속 비밀번호/API 키/Bot Token)·재인증 모달 전부에 적용.
  비밀번호는 입력값이 가려져 오타를 알아채기 어려운데 로그인은 5회 실패 시
  10분 잠기므로 실수 몇 번이 곧바로 잠금이 된다. Caps Lock 상태는
  KeyboardEvent/MouseEvent의 `getModifierState()`로만 읽을 수 있어(focus
  이벤트엔 없음) 첫 키 입력이나 클릭 시점에 안내가 나타난다. 초기화 시점의
  `type="password"` 입력칸을 대상으로 잡으므로 표시/숨기기 토글로 text가 돼도
  계속 동작한다. 로그인 화면은 `dashboard.js`를 안 쓰므로 독립 스크립트로 분리함.

- **비밀번호 로그인**: `.env`의 `WEB_PASSWORD` 설정 시에만 활성화(fail-open —
  미설정 시 인증 자체가 비활성되어 자기잠금 방지). `hmac.compare_digest`로
  타이밍 공격 방어
- **IP 화이트리스트**: 단일 IP 또는 CIDR(`10.73.56.0/24`) 표기 지원. 목록이
  비어있으면 전체 허용, `127.0.0.1`은 항상 허용
- **CSRF 토큰**: 로그인 시 세션에 발급/회전, 모든 페이지에 `<meta
  name="csrf-token">`으로 주입. 인증된 세션의 상태변경 API 요청은
  `X-CSRF-Token` 헤더 검증 필수(REST API 섹션 참고)
- **세션 무효화**: 비밀번호 변경 시 세션에 저장된 지문(pw_fp)이 불일치하게
  되어 다른 브라우저의 기존 세션도 다음 요청에서 자동 로그아웃됨
- **민감 작업 재인증(step-up)**: 전체 시작/중지, 주문 기간 전체 삭제는 요청에
  현재 비밀번호(`_reauth_password`)가 필요. 기존 확인모달에 비밀번호 입력칸을
  조건부로 노출해서 처리(새 모달 없음)
- **브루트포스 방어**: IP당 15분 내 5회 실패 시 10분 잠금, `login_attempts`
  테이블에 영속화(앱 재시작해도 잠금 유지), 잠금 발동 시 텔레그램 1회성 알림
- 이 모든 계층은 `web/auth.py`/`web/routes/api.py`에만 있고 `strategy/*.py`와는
  무관함

## main.py 실행 구조
```
main.py
  → get_config() — settings.yaml + .env 로드
  → db_configure() + create_tables() — DB 초기화/마이그레이션
  → check_integrity() — DB 무결성 검사 (실패 시 텔레그램 경고)
  → backup_database() — 시작 시 백업 1회
  → sync_os_time() — OS 시계 NTP 동기화(상태 확인) 1회
  → ntp_clock.start(cfg) — NTP 기준 시각 보정 시작 + 빗썸 JWT 타임스탬프 패치
  → build_components()
      BithumbClient, TelegramNotifier, BotManager
      NotificationScheduler (APScheduler 시작)
      create_app() — Flask 앱
      TelegramCommandHandler (scheduler 주입)
  → sched.start(), cmd_handler.start()
  → app.run() — 메인 스레드 블록
```

## 시계 오차 대응 (JWT 만료 방지) — 2026-09-18

빗썸 API는 JWT payload의 `timestamp`(ms)를 서버 시각과 대조해 허용 오차를 벗어나면
`expired_jwt` 401을 반환한다. (이하 사고 기록은 이전 환경 기준) 클라우드PC(Windows Server 2012 R2, 몽클라우드)의 시계
드리프트가 심해서 이 오류가 반복됐고, **2026-09-18 새벽에는 3시간 동안 15회 발생하며
그 시간대 매매가 전혀 이뤄지지 않는 사고**가 있었다.

### 2단 방어 구조
1. **`utils/ntp_clock.py` — API 타임스탬프를 OS 시계에서 분리 (주 방어선)**
   - NTP 서버에서 받은 정확한 시각을 **monotonic 시계에 앵커로 고정**하고
     `now()`가 앵커 + 경과시간을 반환한다. monotonic은 시스템 시계 조정의 영향을
     받지 않으므로, **OS 시계가 얼마나 틀어지든 API 타임스탬프는 정확하게 유지된다.**
   - `install_bithumb_time_patch()`가 `python_bithumb.private_api.time`을 교체해
     라이브러리가 JWT를 만들 때(`private_api.py` 47/347/388행의
     `round(time.time() * 1000)`) 보정된 시각을 쓰게 한다. 라이브러리 소스를
     수정하지 않으므로 pip 업그레이드에 영향받지 않는다. `time.sleep` 등 나머지
     속성은 원본 time 모듈로 위임한다.
   - 기본 60초마다 재측정(`ntp_refresh_interval_sec`), `expired_jwt` 감지 시에도
     즉시 재측정한다(UDP 1회라 가볍고 관리자 권한 불필요).
2. **`utils/time_sync.py::sync_os_time()` — OS 시계 (보조)**
   - **Linux(현재)**: OS가 systemd-timesyncd로 상시 동기화하므로 `timedatectl show -p
     NTPSynchronized`로 **상태만 확인**한다(설정 변경·root 불필요). `no`면 실패 알림.
   - Windows: w32tm 재동기화 → PowerShell `Set-Date`. 관리자 권한과 정상 동작하는
     W32Time 서비스가 필요하고 서브프로세스까지 띄우므로 무겁다.
     `exchange/retry.py`는 이걸 **30분에 한 번만**(`_OS_SYNC_COOLDOWN`) 보조로 실행한다.

### 하지 말 것
- **`time_sync.py`에서 OS 시간 서비스 설정을 바꾸지 말 것**(Linux의 timesyncd/chrony 포함). Windows 시절 사례: 과거
  `_configure_w32tm()`이 `sc sidtype`/`sc config`로 서비스를 재설정했는데, 이게 반복
  실행되면서 서비스 SID 유형이 깨져 **OS 재부팅으로도 복구되지 않는 상태**(시스템
  오류 1290 → 이후 `w32tm` 전 명령 액세스 거부)가 됐다. 복구에 `sc sidtype w32time
  none` + 서비스 재등록이 필요했다. 해당 로직은 제거됐고 다시 넣으면 안 된다.
- **시계 관련 성공 알림을 매번 보내지 말 것.** 예전엔 동기화 성공 시마다 텔레그램을
  보내서 밤새 수십 건이 쏟아졌고, 정작 "매매가 멈췄다"는 사실을 그 알림들이 덮어버렸다.
  지금은 ①오차 5초 초과 시 최대 1시간에 1회 정보성 알림, ②NTP·OS 동기화가 **둘 다**
  실패했을 때만 경고를 보낸다.

### 남은 한계
OS 시계가 계속 틀어지는 것 자체는 해결되지 않으므로, DB 기록 시각·일일 결산 경계·
APScheduler 발화 시각은 OS 시계 오차만큼 어긋날 수 있다(현재 관측된 수준은 수십 초라
실무상 영향은 작음). 이것까지 없애려면 `utils/time_utils.py`와 스케줄러도 `ntp_clock`
기준으로 옮겨야 하는데, 영향 범위가 커서 보류 중이다.

## 개발 주의사항

### ★ 최우선: 자동매매 로직 변경 최소화
> 현재 자동매매가 안정적으로 실행 중임. 업그레이드 시 **`strategy/magic_split.py`,
> `strategy/trigger.py`, `strategy/circuit_breaker.py`** 의 매매 로직 핵심 코드는
> 꼭 필요한 경우가 아니면 변경하지 말 것.
> 웹/알림/DB/스케줄러 레이어 개선을 우선적으로 진행할 것.

### 기본 원칙
- 처음 켜는 것은 반드시 웹 또는 텔레그램으로 사람이 한다. 서버 재기동 시에는 **사용자가 켜두었던 종목만**
  조건부로 자동 재가동된다(`auto_resume.py`, 위 "서버 재기동 후 자동 재가동" 참고). 사용자가 끈 종목은 절대 켜지 않는다
- 시작/중지 버튼은 반드시 확인 팝업(confirm modal) 후 실행
- 각 파일은 단일 책임 원칙 준수
- API 키는 .env에서만 로드, 코드 하드코딩 금지
- 모든 예외는 try/except + 로그 기록
- 주문 실행 전 반드시 잔고 확인
- BTC/ETH/XRP/USDT 봇은 완전히 독립적으로 동작
- Linux(Ubuntu) 운영 환경 기준. OS 의존 코드는 `sys.platform` 분기로 격리(time_sync, single_instance)
- 봇 재시작 시 DB에서 이전 상태(기준가/차수) 자동 복구
- 코드 커밋 후 반드시 git push까지 완료

### ★ 코드 변경 후 "홈서버 반영 방법" 반드시 안내
코드를 수정했으면 작업 마무리 답변 끝에 **아래 3단계 중 무엇이 필요한지** 한 줄로
명확히 알려줄 것(근거가 된 변경 파일 종류도 함께). 여러 개에 걸치면 가장 높은 단계 기준.
사용자는 이 안내를 보고 전략 재가동 수고를 감수할지 판단한다.
(미니PC에서 직접 수정했다면 `git pull`은 생략. 다른 PC에서 수정했다면 먼저 미니PC에서 `git pull`)

| 단계 | 언제 | 미니PC에서 할 일 | 전략 재가동 |
|---|---|---|---|
| **① 새로고침만** | 정적 파일만 변경: `web/static/**`(js/css/이미지/manifest) | 브라우저 새로고침 | **불필요** (봇 계속 가동) |
| **② 서비스 재시작** | `.py` 파일, `web/templates/*.html`(운영 모드는 템플릿 캐시), `config/settings.default.yaml`·설정 로딩 구조 변경 | `cs-restart` (= `docker compose restart`) | **자동** — 켜두었던 종목은 재기동 후 자동 재가동(텔레그램으로 결과 알림). 재가동을 원치 않으면 `cs-restart -n` |
| **③ 이미지 재빌드** | `requirements.txt`, `Dockerfile`, `docker-compose.yml` 변경, Python 버전 변경 | `cs-rebuild` (= `docker compose up -d --build`) | **자동** (②와 동일, `-n` 지원) |

- `requirements.txt`가 바뀌면 ③ `cs-rebuild`로 안내할 것. 호스트 `.venv`는 테스트 실행용으로만 쓴다(운영은 컨테이너).
- `python main.py`를 수동으로 따로 실행하는 것은 **선택지가 아니다** — 컨테이너(또는 서비스) 프로세스가 살아
  있으면 단일 인스턴스 잠금(`utils/single_instance.py`, `data/cryptosplit.lock`) 때문에 새
  실행이 즉시 종료되고 옛 코드가 계속 돈다.
- 상태/로그: `cs-status`(자동매매 현황 — `scripts/bot_status.py`, DB 읽기 전용 + 빗썸 공개 시세), `cs-svc`(컨테이너/서비스 상태),
  `cs-log`, `cs-trade`, `cs-err` (`scripts/cs_aliases.sh`, 사용자에게 안내할 때도 이 단축 명령을 쓴다).
- 테스트 로그는 `tests/conftest.py`가 `CRYPTOSPLIT_LOG_DIR`로 임시 폴더에 보낸다. 운영 `logs/`에 테스트의 가짜 오류가 섞이지 않게 하기 위함이다.
  `cs-stop`(docker stop)은 SIGTERM → `graceful_shutdown`(봇 중지+미체결 취소)을 거친다(최대 60초).
- 가능하면 ② 이상이 필요한 변경과 ①로 충분한 변경을 커밋 단위로 나눠, 프론트만 고친
  경우 전략 재가동 없이 반영할 수 있게 한다.

### 클릭이 한 번에 안 먹던 문제 — 원인과 대응 (2026-09-19)
버튼을 한 번 눌러서는 반응이 없고 두세 번 눌러야 동작하는 증상(특히 모바일)의
원인이 하나가 아니라 여러 개가 겹친 것이었다. 되돌리지 말 것:
1. **폴링이 브라우저 연결을 점유** — 홈은 4초, 전략은 3초마다 `/api/strategy`를
   부르는데 이 요청이 빗썸 시세를 4종목 순차 조회하느라 느려질 때가 있다. 응답이
   주기보다 늦으면 다음 틱이 그대로 겹쳐 나가고, 호스트당 동시 연결 6개가
   폴링으로 차면 뒤이어 누른 버튼의 POST가 큐에서 대기한다.
   → `_fetchActivePage()`가 ①이전 폴링이 진행 중이면 이번 틱을 건너뛰고,
   ②사용자 요청(`_apiFetch`)이 하나라도 나가 있으면 폴링을 양보하며,
   ③화면이 가려지면(`visibilitychange`) 폴링 자체를 멈춘다.
2. **응답 대기 중 아무 피드백이 없음** — 눌렀는데 1~2초간 변화가 없으니 다시
   누르고, 그 두 번째 클릭이 중복 요청이 되거나 모달 전환과 겹쳤다.
   → `_busy(el, fn)` / `_onClickBusy(id, fn)`로 버튼을 잠그고 스피너를 띄운다.
   새 비동기 버튼을 추가할 때는 반드시 이 헬퍼를 쓸 것.
3. **부트스트랩 모달 전환 경합** — 닫히는 애니메이션(0.15초) 중에 `show()`를
   부르면 무시된다. "확인 → 다음 모달" 흐름에서 두 번째 모달이 안 떴다.
   → `_watchModal()`/`_showModal()`로 닫힘 완료 후 열도록 직렬화. 모달을 열
   때는 `inst.show()`를 직접 부르지 말고 `_showModal()`을 쓸 것.
4. **폴링이 입력 중인 값을 덮어씀** — 전략 탭은 3초마다 입력칸을 서버값으로
   되돌려 써서 "저장이 안 먹는다"고 느끼게 했다.
   → 포커스 중인 요소는 건드리지 않는다(`document.activeElement` 비교).
5. **헤더 로고가 1.8MB JPEG** — 24px로 표시하면서 원본을 그대로 받아
   초기 로딩이 느렸다. → `logo-64.png`(8KB)로 교체.
6. **더블탭 확대 대기 / 작은 터치 영역** — `touch-action: manipulation`과
   폰 폭 최소 높이(`@media (max-width: 430px)`)로 대응.

### 접속 안 됨 / 전략 탭 무한 로딩 / 버튼 무반응 — 후속 대응 (2026-10-27)
위 대응 후에도 남아 있던 증상의 근본 원인은 **"응답이 영원히 안 오는 요청"**이었다.
되돌리지 말 것:
1. **python_bithumb의 `requests` 호출에 timeout이 전혀 없음** — 네트워크가 잠깐
   끊기면 HTTP 요청이 무한정 매달린다. `exchange/bithumb_client.py`의
   `_install_http_timeouts()`가 라이브러리 모듈의 `requests`를 `_TimeoutRequests`
   대리 객체로 교체해 기본 timeout을 주입한다(ntp_clock의 time 패치와 같은 방식,
   라이브러리 소스 무수정). 공개 API(3s 연결/5s 응답), 비공개 GET(3s/10s).
   **주문·취소(POST/DELETE)는 연결 타임아웃만 건다** — 응답 대기 중에 끊으면
   "주문은 들어갔는데 실패로 처리"되는 상태가 생기므로 읽기 타임아웃을 넣지 말 것.
2. **웹 시세 조회가 종목마다 개별 + 재시도(1→2→4초)** — 거래소가 조금만 느려도
   `/api/strategy` 1회가 수십 초. `web/routes/api.py::_get_price_cached()`는 이제
   ①4초 캐시 → ②가동 중인 봇 루프가 1초마다 받아둔 값(`BithumbClient.peek_price`)
   → ③전 종목 일괄 조회 1회(`get_current_prices`, 재시도 없음) 순서이고, 동시
   요청은 락으로 한 번만 조회, 실패 시 직전 값을 보여준다.
3. **프론트 fetch에 타임아웃이 없음** — 요청 하나가 매달리면 `_pollPromise`가 안
   끝나 폴링·탭 전환이 통째로 멈췄다(전략 탭 무한 로딩). `_fetchWithTimeout()`으로
   조회 15초/동작 60초(`FETCH_TIMEOUT`)에 끊는다.
4. **`BotManager`가 전 종목 공용 락 하나** — 한 종목의 시작(캐치업 매수)/중지(미체결
   취소)가 오래 걸리면 다른 종목 버튼이 그 뒤에서 대기했다 → 종목별 락(`_locks`).
5. **Bootstrap을 외부 CDN에서 로드** — `<head>`의 CSS가 렌더링을 막아 CDN이 느리면
   흰 화면에서 멈췄다 → `web/static/vendor/`에 로컬 번들(v5.3.3). 정적 파일은
   `?v=<수정시각>` 버전 쿼리 + 30일 캐시(`web/app.py`), 웹 서버는 HTTP/1.1
   keep-alive(`main.py::_KeepAliveHandler`) — VPN 경유 접속에서 요청마다
   TCP 연결을 새로 맺던 지연 제거.
6. **실현손익 전체기간 조회가 끝나지 않음** — 매도별 매수 매칭 하위 쿼리
   (`order_repo._fetch_matched_rounds`)를 받쳐줄 인덱스가 없어 O(N²)였다(주문 4만 건
   137초). `idx_orders_round_match (symbol, round_no, side, status, filled_at)` 추가로
   0.2초. 수수료율/멤버십 이력 조회는 호출당 날짜별 캐시(`rate_cache`). **건별 계산 자체는
   2만 건에 0.03초라 병목이 아니다** — 일별 합계 사전집계 테이블로 바꿀 필요 없음
   (요율 소급·주문 삭제 시 정합성 관리 부담만 생김). 남은 병목이던 전송량(수 MB)은
   `web/app.py::_gzip()`이 JSON/HTML을 gzip 압축해 1/14로 줄인다. 그래도 느리면
   다음 단계는 서버측 페이지네이션(요약은 서버 계산, 50건만 전송).
   목록 조회 중/실패는 화면에 표시(`_fetchTradesActive`, 타임아웃 `FETCH_TIMEOUT.list` 60초).

### 주문 취소는 "확정" 후에만 다음 단계로 (2026-11-08)
빗썸 취소 API가 타임아웃·`expired_jwt`로 실패해도 예전 코드는 DB를 `cancelled`로 바꾸고
새 주문을 냈다. 그래서 옛 주문이 거래소에 살아남아 **미체결 주문이 여러 개 쌓였고**
(특히 간격 1원인 USDT), 2026-06~11 사이 **261건이 실제로 체결됐는데도 DB에는 취소로
남아** 차수·손익에서 빠졌다. 되돌리지 말 것:
- 모든 취소는 `order/canceller.py::cancel_confirmed()`를 거친다. 이 함수는 취소를 요청한 뒤
  주문 조회로 `cancelled`/`filled`가 확정될 때까지 확인한다(최대 약 6초). 확정되지 않으면
  `None`을 반환한다.
- `MagicSplit._handle_timeouts`: 확정되지 않으면 주문 추적을 유지하고 30초 뒤 재시도한다.
  새 주문은 내지 않는다. 취소 중 체결되면 정상 체결로 처리하고, 부분 체결은 취소 확정
  **후**의 수량으로 정산한다.
- `cancel_all`(중지·초기화): 체결 없이 취소가 확정된 주문만 DB `cancelled`로 바꾼다. 체결됐거나
  확정되지 않은 주문은 `open`으로 남기고, 다음 시작 때 `_reconcile_open_orders`가 정산한다.
- **이중 안전장치** `order/canceller.py::clean_orphan_orders()`(스케줄러 `_job_orphan_orders`, 10분마다):
  빗썸 미체결 목록과 봇 DB를 대조한다. DB에는 취소/체결로 적혔거나, DB에는 open인데 가동 중인 봇이
  추적하지 않는(`MagicSplit.pending_order_ids`) **봇 주문**이 빗썸에 살아 있으면 취소하고 알린다.
  **DB에 없는 주문은 수동 주문이므로 절대 건드리지 않는다.** 중지된 종목의 DB open 주문은 다음 시작
  때 reconcile이 처리하므로 건너뛴다. 봇 루프와의 경합을 피하려고 취소 직전에 거래소 상태·DB·추적
  여부를 다시 확인한다. 시작/중지가 진행 중인 종목(`BotManager._locks`가 잠긴 종목)도 건너뛴다.
- 수동 매매와 함께 쓰는 계좌다. 봇은 "주문 가능 잔고"(`balance`, 묶인 금액 제외)를 보므로, 수동 주문이
  코인을 묶으면 봇 매도가 막힌다. 그래서 `_place_sell`이 잔고 부족일 때 `send_sell_blocked`를 1회
  보내고, 매도 주문에 성공하면 플래그를 리셋한다.
- 빗썸 취소는 비동기라 응답 `state`가 `wait`인 것이 정상이다. 예전 로그의 "주문 취소: → 실패"
  2만여 건은 실패가 아니었다. 지금은 "접수(state=wait)"로 기록된다.

### 빗썸 장애 시 알림 폭주 / 원인 불명 오류 — 2026-11-23
01:00~07:30 빗썸이 HTTP 200에 평소와 다른 JSON을 보냈다(공개·비공개 API 모두, 키 만료 아님). python_bithumb은
응답 형식을 검증하지 않아 `string indices must be integers` 같은 오류만 남았고, 봇 루프는 10회마다 알림 후
카운터를 0으로 되돌려 종목당 1분 남짓마다 텔레그램이 쏟아졌다(999+). 되돌리지 말 것:
- `MagicSplit._loop`: 연속 10회 실패 시 첫 알림 → 계속되면 1시간마다 재알림 → 회복 시 `send_api_recovered` 1회.
  루프 자체는 멈추지 않고 계속 재시도한다.
- `exchange/bithumb_client.py`: `_TimeoutRequests`가 스레드별 마지막 응답을 보관하고, 래퍼 메서드
  (`@_explain_failures`, `cancel_order`는 `_note_failure`)가 실패하면 원본 응답(HTTP 상태·주요 헤더·본문 4000자)을
  **`logs/exchange.bad_response.log`**에 남긴다(같은 응답 반복은 10분에 1회만 전체 기록). 해석 오류
  (TypeError/KeyError/AttributeError/IndexError/JSON)는 응답 요약을 담은 `exchange.errors.BithumbResponseError`로
  바꿔 던진다 — 재시도 대상이며 인증 오류로 오판하지 않는다(`retry._is_auth_error`).
- 장애가 다시 나면 `logs/exchange.bad_response.log`를 먼저 볼 것.

### 자동 보안 업데이트가 서비스를 재시작하지 못하게 (2026-11-14)
(2026-11-15 이후로는 재시작돼도 `auto_resume.py`가 켜두었던 종목을 다시 가동하지만, 불필요한 재시작과
캐치업 매수를 피하려고 이 설정은 유지한다.)
Ubuntu의 unattended-upgrades가 libc를 갱신한 뒤 needrestart가 `cryptosplit.service`를 자동으로
재시작했다. 자동 시작 금지 원칙 때문에 전 종목이 중지 상태로 올라왔고, 06:15~06:55 동안 매매가 멈췄다.
`install_service.sh`가 `/etc/needrestart/conf.d/cryptosplit.conf`(`override_rc ... = 0`)로 이 서비스를
자동 재시작 대상에서 뺀다. 갱신된 라이브러리는 다음 수동 `cs-restart` 때 반영된다.


### 테스트
- `pytest tests/`는 **전부 통과해야 정상**이다(2026-11-16, 457개). 예전엔 45개 사전 실패를 기준선으로
  삼았지만, 낡은 단언을 현재 동작에 맞게 정리했다 — 이제 실패가 하나라도 나오면 회귀로 볼 것.
- 테스트가 운영 환경을 건드리지 않게 지킬 것:
  - `tests/conftest.py`: 설정 파일 쓰기 차단, 로그·자동 재가동 표식 파일을 임시 폴더로, 취소 확인 대기 제거.
  - `main()`을 부르는 테스트(test_stage11)는 단일 인스턴스 잠금·백업·시계 확인·NTP 패치·시그널 등록·
    자동 재가동을 모두 모의(mock)로 막는다. 운영 컨테이너가 잠금을 쥐고 있어도 테스트가 돌아야 한다.
  - 거래소 mock은 취소 요청 전에는 `open`, 후에는 `cancelled`로 답해야 한다(`cancel_confirmed`가 확인함).
- `test_stage1.py`는 실제 `config/settings.yaml`을 읽으므로 값이 아니라 형식만 검증한다.
- 로컬 anaconda 환경에서는 `test_stage4.py`가 numpy/pandas ABI 불일치로 실패할 수 있다(코드와 무관, `.venv` 사용).
