'use strict';

// ── 상수 ──────────────────────────────────────────────────────────────────────

const TIER_COLORS = {
    '화이트': '#9E9E9E',
    '블루':   '#2196F3',
    '그린':   '#4CAF50',
    '퍼플':   '#9C27B0',
    '오렌지': '#FF9800',
    '블랙':   '#757575',
};

const API = {
    cumulative:       '/api/pnl/cumulative',
    pnlDaily:         '/api/pnl/daily',
    pnlStats:         '/api/pnl/stats',
    pnlHourly:        '/api/pnl/hourly',
    pnlWeekday:       '/api/pnl/weekday',
    assets:           '/api/assets/exchange',
    assetsHistory:    '/api/assets/history',
    manualPrice:      '/api/assets/manual-price',
    strategy:         '/api/strategy',
    investment:       '/api/investment',
    todayPnl:         '/api/pnl/today',
    strategySettings: '/api/strategy/settings',
    planner:          '/api/strategy/planner',
    tradeFills:       '/api/trades/fills',
    tradePnl:         '/api/trades/pnl',
    deleteOrders:     '/api/trades/orders',
    start:            '/api/bot/start',
    stop:             '/api/bot/stop',
    reset:            '/api/bot/reset',
    botGap:           '/api/bot/gap',
    startAll:         '/api/bot/start_all',
    stopAll:          '/api/bot/stop_all',
    bulkEnabled:      '/api/bot/bulk_enabled',
};

const PROJECT_START_DATE = '2026-06-01';  // 개발 시작월 — "전체" 조회 시작일

const COIN_META = {
    BTC:   { name: '비트코인',  letter: 'BTC',  css: 'cs-coin-BTC'   },
    ETH:   { name: '이더리움',  letter: 'ETH',  css: 'cs-coin-ETH'   },
    XRP:   { name: '엑스알피', letter: 'XRP',  css: 'cs-coin-XRP'   },
    USDT:  { name: '테더',      letter: 'USDT', css: 'cs-coin-USDT'  },
};

const COIN_ICON_SVG = {
    BTC:  '/static/images/coins/btc.svg',
    ETH:  '/static/images/coins/eth.svg',
    XRP:  '/static/images/coins/xrp.svg',
    USDT: '/static/images/coins/usdt.svg',
};

function _coinIconHtml(sym, meta) {
    const src = COIN_ICON_SVG[sym];
    if (src) return `<img class="cs-coin-icon" src="${src}" alt="${sym}" width="40" height="40">`;
    return `<div class="cs-coin-icon ${meta.css}">${meta.letter}</div>`;
}

const POLL = { realtime: 4000, pnl: 15000, assets: 20000, strategy: 3000 };
// 요청 타임아웃(ms) — 조회는 짧게(다음 폴링이 다시 가져온다), 시작/중지 같은 동작은
// 서버에서 주문 취소·캐치업 매수까지 할 수 있어 넉넉하게. 체결/손익 내역은 사용자가
// 직접 누른 기간 조회(전체기간은 수만 건)라 폴링보다 길게 기다린다.
const FETCH_TIMEOUT = { read: 15000, list: 60000, action: 60000 };

// ── 상태 ──────────────────────────────────────────────────────────────────────

let _csrfToken      = '';
let _modal         = null;
let _gapModal      = null;
let _gapSymbol     = null;
let _pendingAction = null;
let _pendingSymbol = null;
let _activePage    = 'home';
let _timer         = null;
const BOT_SYMBOLS  = [];

let _homeToday = null;   // 오늘 매수/매도 총액 (DB 조회, 매 틱 갱신)

let _stratData      = null;
let _stratActiveSym = null;
let _stratTableOpen = false;
let _stratModeUserSet   = false;
let _stratInputsUserSet = false;

let _pnlChart        = null;
let _pnlHourlyChart  = null;
let _pnlPeriod       = 30;
let _pnlSymbol       = '';      // '' = 전체
let _pendingBulk     = null;    // 'start' | 'stop'

let _assetsHistoryChart  = null;
let _assetsPeriod        = 30;
let _assetHistoryLoaded  = false;

let _hourlyChartMode = 'hour';  // 'hour' | 'weekday'
let _lastHourlyData  = null;
let _lastWeekdayData = null;
let _distTradeCounts = [];

let _tradesActiveSubTab = 'summary';
let _tradesStart        = '';
let _tradesEnd          = '';
let _tradesSym          = 'all';
let _tradesQuickRange   = 'day';
let _tradesJumpUsed     = false;  // 보조 선택기로 기본(오늘 기준) 외 특정 날짜를 골랐는지
let _tradesDeleteMode   = false;
const TRADES_PRESET_KEY = 'cs-trades-presets';
let _selectedOrderIds   = new Set();
let _pendingDeleteFn    = null;
let _pendingRebaseFn    = null;
let _pendingConfirmFn   = null;  // 범용 확인 모달 콜백 (전략/설정 저장 등)
let _settingsData       = null;  // 설정 탭 마지막 조회값 — 변경 여부 판정용
let _pollPromise        = null;  // 진행 중인 폴링 — 응답이 밀릴 때 요청이 쌓이는 것 방지
let _userActions        = 0;     // 진행 중인 사용자 요청 수 — 그 동안 폴링을 양보한다

// 투자내역 페이징 — 기간 전체 데이터를 받아 요약은 전체로, 표는 페이지 단위로 렌더
const TRADES_PAGE_SIZE = 50;
let _fillsAll  = [];
let _pnlAll    = [];
let _fillsPage = 1;
let _pnlPage   = 1;

// ── 화면 테마 (자동/라이트/다크) ──────────────────────────────────────────────
// 선택값은 이 기기의 localStorage('cs-theme')에만 둔다. 첫 페인트 전 적용은
// base.html <head>의 인라인 스크립트가 하고, 여기서는 토글 UI와 변경만 다룬다.

function _themeChoice() {
    try {
        const t = localStorage.getItem('cs-theme');
        return (t === 'light' || t === 'dark') ? t : 'auto';
    } catch (_) { return 'auto'; }
}

function _isDarkTheme(choice) {
    return choice === 'dark' ||
        (choice !== 'light' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

function _applyTheme(choice, recolor = true) {
    const root = document.documentElement;
    if (choice === 'light' || choice === 'dark') root.setAttribute('data-theme', choice);
    else root.removeAttribute('data-theme');
    document.getElementById('theme-color-meta')
        ?.setAttribute('content', _isDarkTheme(choice) ? '#1B1710' : '#FFF3D3');
    document.querySelectorAll('#theme-toggle .cs-mode-btn').forEach(b =>
        b.classList.toggle('active', b.dataset.themeChoice === choice));
    if (recolor) _recolorCharts();
}

// 차트는 그릴 때 읽은 색을 계속 쓰므로, 테마가 바뀌면 지우고 다시 그린다.
function _recolorCharts() {
    [_pnlChart, _pnlHourlyChart, _assetsHistoryChart].forEach(c => c?.destroy());
    _pnlChart = _pnlHourlyChart = _assetsHistoryChart = null;
    _fetchActivePage(true);
}

function _initTheme() {
    if (typeof Chart !== 'undefined') {
        Chart.defaults.font.family = "'Pretendard', -apple-system, BlinkMacSystemFont, sans-serif";
    }
    _applyTheme(_themeChoice(), false);
    document.getElementById('theme-toggle')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-theme-choice]');
        if (!btn) return;
        const choice = btn.dataset.themeChoice;
        try {
            if (choice === 'auto') localStorage.removeItem('cs-theme');
            else localStorage.setItem('cs-theme', choice);
        } catch (_) {}
        _applyTheme(choice);
    });
    window.matchMedia?.('(prefers-color-scheme: dark)')
        .addEventListener?.('change', () => { if (_themeChoice() === 'auto') _applyTheme('auto'); });
}

// ── PC 모니터 레이아웃 ─────────────────────────────────────────────────────────
// 폭 1024px 이상이면 CSS가 사이드 메뉴 + 전체 화면 배치로 바꾼다. 그때는 전략 탭
// 오른쪽 칸이 비지 않도록 그리드 플래너를 펼쳐 둔다.
function _initWideLayout() {
    const mq = window.matchMedia?.('(min-width: 1024px)');
    if (!mq) return;
    const apply = () => { if (mq.matches && !_stratTableOpen) _togglePriceTable(); };
    apply();
    mq.addEventListener?.('change', apply);
}

// ── 하단 탭바: 아래로 스크롤하면 숨기고, 위로 올리면 다시 보인다 ─────────────
// 내용은 탭바 밑으로 흘러가고(#cs-main 이 화면 끝까지), 탭바는 떠 있는 알약이다.
function _initNavAutoHide() {
    const main = document.getElementById('cs-main');
    const nav  = document.querySelector('.cs-bottom-nav');
    if (!main || !nav) return;
    let lastY = main.scrollTop;
    main.addEventListener('scroll', () => {
        const y = main.scrollTop;
        const dy = y - lastY;
        if (Math.abs(dy) < 6) return;
        const atBottom = y + main.clientHeight >= main.scrollHeight - 4;
        nav.classList.toggle('is-hidden', dy > 0 && y > 80 && !atBottom);
        lastY = y;
    }, { passive: true });
    nav.addEventListener('click', () => nav.classList.remove('is-hidden'));
}

// ── 초기화 ────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
    _csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';
    _initTheme();
    _initWideLayout();
    _initNavAutoHide();

    // 심볼 목록 읽기
    const symEl = document.getElementById('cs-symbols');
    if (symEl) {
        symEl.dataset.symbols.split(',').filter(Boolean).forEach(s => BOT_SYMBOLS.push(s.trim()));
    }

    const confirmModalEl = document.getElementById('confirmModal');
    _modal = new bootstrap.Modal(confirmModalEl);
    _watchModal(confirmModalEl);
    const confirmBtn = document.getElementById('confirmBtn');
    confirmBtn.addEventListener('click', () => _busy(confirmBtn, _executeAction));
    // 비밀번호 재인증 입력칸 등에서 Enter로도 확인 버튼과 동일하게 동작하도록 지원
    confirmModalEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('confirmBtn').click();
        }
    });

    const gapModalEl = document.getElementById('gapModal');
    if (gapModalEl) {
        _gapModal = new bootstrap.Modal(gapModalEl);
        _watchModal(gapModalEl);
        const gapBtn = document.getElementById('gapConfirmBtn');
        gapBtn.addEventListener('click', () => _busy(gapBtn, _executeGapAction));
    }

    // 이벤트 위임 (시작/중지 버튼)
    document.addEventListener('click', e => {
        const btn = e.target.closest('[data-action][data-symbol]');
        if (btn) _busy(btn, () => _openConfirm(btn.dataset.symbol, btn.dataset.action));
    });

    // 누적손익 기간 선택 (차트/통계)
    const pnlPeriod = document.getElementById('pnl-period');
    if (pnlPeriod) pnlPeriod.addEventListener('change', () => {
        const v = parseInt(pnlPeriod.value);
        _pnlPeriod = Number.isNaN(v) ? 30 : v;   // 0 = 전체
        _fetchCumulative();                       // 요약도 기간 반영
    });

    // 누적손익 코인 선택 (전체/코인별)
    const pnlSymbol = document.getElementById('pnl-symbol');
    if (pnlSymbol) pnlSymbol.addEventListener('change', () => {
        _pnlSymbol = pnlSymbol.value || '';
        _fetchCumulative();
    });

    // 보유자산 변동 추이 기간 선택
    const assetsPeriod = document.getElementById('assets-history-period');
    if (assetsPeriod) assetsPeriod.addEventListener('change', () => {
        const v = parseInt(assetsPeriod.value);
        _assetsPeriod = Number.isNaN(v) ? 30 : v;   // 0 = 전체
        _fetchAssetHistory();
    });

    // 시간대별/요일별 분포 토글
    const distToggle = document.getElementById('dist-mode-toggle');
    if (distToggle) distToggle.addEventListener('click', (e) => {
        const btn = e.target.closest('.cs-mode-btn');
        if (!btn) return;
        _hourlyChartMode = btn.dataset.mode;
        distToggle.querySelectorAll('.cs-mode-btn').forEach(b =>
            b.classList.toggle('active', b === btn));
        _renderDistChart();
    });

    // 실시간 전체 제어 버튼
    document.getElementById('bulk-start-btn')?.addEventListener('click', () => _confirmBulk('start'));
    document.getElementById('bulk-stop-btn')?.addEventListener('click',  () => _confirmBulk('stop'));

    // 거래소자산 새로고침 버튼
    _onClickBusy('assets-refresh-btn', () => _fetchAssets());

    // 수동 평균매수가 편집 버튼 (이벤트 위임)
    document.addEventListener('click', e => {
        const editBtn   = e.target.closest('.cs-edit-price-btn');
        const saveBtn   = e.target.closest('.cs-save-price-btn');
        const cancelBtn = e.target.closest('.cs-cancel-price-btn');
        if (editBtn)   _openPriceEdit(editBtn.dataset.symbol);
        if (saveBtn)   _savePriceEdit(saveBtn.dataset.symbol);
        if (cancelBtn) _closePriceEdit(cancelBtn.dataset.symbol);
    });

    // 전략현황: 심볼탭 / 체결내역탭 클릭 (이벤트 위임)
    document.addEventListener('click', e => {
        const symBtn = e.target.closest('#strat-sym-tabs .cs-chip');
        if (symBtn) {
            _stratModeUserSet   = false;
            _stratInputsUserSet = false;
            _stratActiveSym = symBtn.dataset.sym;
            document.querySelectorAll('#strat-sym-tabs .cs-chip').forEach(b =>
                b.classList.toggle('active', b.dataset.sym === _stratActiveSym));
            const symData = _stratData?.symbols?.find(s => s.symbol === _stratActiveSym);
            if (symData) _renderStratSettings(symData);
            if (_stratTableOpen) _calcAndRenderPriceTable();
            return;
        }
    });

    // 전략현황: 트리거 방식 토글
    document.addEventListener('click', e => {
        const modeBtn = e.target.closest('#strat-mode-toggle .cs-mode-btn');
        if (!modeBtn) return;
        _stratModeUserSet = true;
        const mode = modeBtn.dataset.mode;
        document.querySelectorAll('#strat-mode-toggle .cs-mode-btn').forEach(b =>
            b.classList.toggle('active', b.dataset.mode === mode));
        _applyTriggerMode(mode);
        _updateStratCalc();
        if (_stratTableOpen) _calcAndRenderPriceTable();
    });

    // 전략현황: 입력값 변경 → 자동계산/테이블 갱신
    ['strat-input-trigger', 'strat-input-trigger-sell', 'strat-input-rounds', 'strat-input-amount', 'strat-input-start-price'].forEach(id => {
        document.getElementById(id)?.addEventListener('input', () => {
            _stratInputsUserSet = true;
            _updateStratCalc();
            if (_stratTableOpen) _calcPlannerDebounced();
        });
    });
    document.getElementById('strat-input-auto-rebase')?.addEventListener('change', () => {
        _stratInputsUserSet = true;
    });

    // 전략현황: 저장 / 테이블 토글
    _onClickBusy('strat-save-btn',   _saveStratSettings);
    document.getElementById('strat-table-btn')?.addEventListener('click', _togglePriceTable);
    _onClickBusy('strat-rebase-btn', _confirmRebaseStartPrice);

    _initBottomNav();
    _initPullToRefresh();
    _initTradesPage();
    _initSettingsPage();
    _initTier();

    // 첫 화면: 주소(/strategy 등)가 우선. 루트('/')로 들어왔을 때만 이 브라우저 탭에서
    // 마지막으로 보던 화면(sessionStorage)을 복원한다 — 예전 즐겨찾기·홈화면 바로가기 호환.
    const _route = _parseRoute(location.pathname) || {
        page: PAGES.includes(sessionStorage.getItem('cs-page')) ? sessionStorage.getItem('cs-page') : 'home',
        sub:  TRADES_TABS.includes(sessionStorage.getItem('cs-trades-tab')) ? sessionStorage.getItem('cs-trades-tab') : 'summary',
    };
    if (_route.page === 'trades' && _route.sub) _switchTradesTab(_route.sub, false, false);
    _switchPage(_route.page, false, false);
    // 현재 화면을 기록(뒤로가기 기준점). 루트 홈은 '/' 그대로 둔다.
    const _initUrl = (location.pathname === '/' && _activePage === 'home')
        ? '/' : _routeUrl(_activePage, _tradesActiveSubTab);
    history.replaceState(_routeState(), '', _initUrl + location.search);

    window.addEventListener('popstate', (e) => {
        _applyRoute(e.state || _parseRoute(location.pathname));
    });

    _startPolling();

    // 화면이 가려져 있는 동안(다른 앱/탭)에는 폴링을 멈추고, 돌아오면 즉시 한 번 갱신
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            if (_timer) { clearInterval(_timer); _timer = null; }
        } else if (!_timer) {
            _startPolling();
        }
    });
});

// ── 하단 네비 ─────────────────────────────────────────────────────────────────

function _initBottomNav() {
    document.querySelectorAll('.cs-nav-item').forEach(btn => {
        btn.addEventListener('click', () => _switchPage(btn.dataset.page));
    });
}

// push=false: 뒤로/앞으로(popstate) 처리 중 — 주소는 브라우저가 이미 바꿔놨다
// restart=false: 첫 진입 시 — 폴링은 초기화 끝에 한 번만 시작한다
function _switchPage(page, push = true, restart = true) {
    if (page === _activePage) return;
    _activePage = page;
    sessionStorage.setItem('cs-page', page);
    document.querySelectorAll('.cs-page').forEach(el =>
        el.classList.toggle('active', el.id === `page-${page}`)
    );
    document.querySelectorAll('.cs-nav-item').forEach(el =>
        el.classList.toggle('active', el.dataset.page === page)
    );
    if (push) _pushRoute();
    if (restart) _restartPolling();
}

function _switchTradesTab(tab, push = true, restart = true) {
    if (tab === _tradesActiveSubTab) return;
    const leavingListTab = _tradesActiveSubTab === 'fills' || _tradesActiveSubTab === 'pnl';
    _tradesActiveSubTab = tab;
    sessionStorage.setItem('cs-trades-tab', tab);
    document.querySelectorAll('#trades-sub-tabs .cs-home-tab').forEach(b =>
        b.classList.toggle('active', b.dataset.tradesTab === tab));
    document.querySelectorAll('.cs-trades-panel').forEach(p =>
        p.classList.toggle('active', p.id === `trades-tab-${tab}`));
    const filterWrap = document.getElementById('trades-filter-wrap');
    const isListTab  = tab === 'fills' || tab === 'pnl';
    if (filterWrap) filterWrap.style.display = isListTab ? '' : 'none';
    if (leavingListTab && !isListTab && _tradesDeleteMode) _toggleDeleteMode();
    if (tab === 'assets' && !_assetHistoryLoaded) {
        _assetHistoryLoaded = true;
        _fetchAssetHistory();
    }
    if (push) _pushRoute();
    if (restart) _restartPolling();
}

// ── 주소(경로) ↔ 탭 ──────────────────────────────────────────────────────────
// 탭마다 /home, /strategy, /trades/<서브탭>, /settings 주소를 갖는다. 화면은 한 페이지라
// 탭 전환은 지금처럼 즉시 일어나고 주소만 바뀐다 — 즐겨찾기/주소 직접 입력/뒤로가기가
// 탭 단위로 동작한다. 서버 쪽 경로는 web/routes/dashboard.py.

const PAGES       = ['home', 'strategy', 'trades', 'settings'];
const TRADES_TABS = ['summary', 'fills', 'pnl', 'assets'];

function _routeUrl(page, sub) {
    if (page === 'trades' && sub && sub !== 'summary') return `/trades/${sub}`;
    return `/${page}`;
}

// 경로를 {page, sub}로 — 루트('/')나 모르는 경로는 null
function _parseRoute(path) {
    const parts = path.split('/').filter(Boolean);
    if (!PAGES.includes(parts[0])) return null;
    const sub = parts[0] === 'trades'
        ? (TRADES_TABS.includes(parts[1]) ? parts[1] : 'summary')
        : null;
    return { page: parts[0], sub };
}

function _routeState() {
    return { page: _activePage, sub: _tradesActiveSubTab };
}

function _pushRoute() {
    const url = _routeUrl(_activePage, _tradesActiveSubTab);
    const cur = location.pathname === '/' ? '/home' : location.pathname;
    if (cur !== url) history.pushState(_routeState(), '', url);
}

// 뒤로/앞으로 — 주소에 맞춰 탭만 바꾸고 기록은 남기지 않는다
function _applyRoute(route) {
    if (!route) route = { page: 'home', sub: null };
    const pageChanged = route.page !== _activePage;
    if (route.page === 'trades' && route.sub) {
        _switchTradesTab(route.sub, false, !pageChanged);
    }
    _switchPage(route.page, false);
}

// ── 폴링 ──────────────────────────────────────────────────────────────────────

function _startPolling() {
    _fetchActivePage(true);   // 탭 진입/복귀 직후에는 양보하지 않고 바로 한 번 갱신
    let ms;
    if (_activePage === 'home') ms = POLL.realtime;
    else if (_activePage === 'strategy') ms = POLL.strategy;
    else if (_activePage === 'trades') {
        if (_tradesActiveSubTab === 'summary')     ms = POLL.pnl;
        else if (_tradesActiveSubTab === 'assets') ms = POLL.assets;
        else return;  // 체결/실현손익은 수동 조회, 폴링 없음
    } else return;  // 설정 등
    _timer = setInterval(() => _fetchActivePage(), ms);
}

function _restartPolling() {
    if (_timer) { clearInterval(_timer); _timer = null; }
    _startPolling();
}


// 폴링 응답이 느릴 때(클라우드PC + VPN + 거래소 API) 다음 틱이 그대로 겹쳐서
// 나가면 브라우저의 호스트당 동시 연결(6개)이 폴링으로 가득 차고, 그 뒤에 눌린
// 버튼의 POST가 큐에서 대기하게 된다 — 이것이 "클릭이 한 번에 안 먹는" 주원인이다.
// 이전 폴링이 끝나지 않았으면 이번 틱은 건너뛴다.
function _fetchActivePage(force = false) {
    // 사용자가 누른 요청(시작/중지/저장 등)이 처리 중이면 폴링은 양보한다
    if (!force && _userActions > 0) return Promise.resolve();
    if (_pollPromise) {
        if (!force) return _pollPromise;
        return _pollPromise.then(() => _fetchActivePage(true));
    }
    _pollPromise = _doFetchActivePage().finally(() => { _pollPromise = null; });
    return _pollPromise;
}

async function _doFetchActivePage() {
    try {
        if (_activePage === 'home') {
            await Promise.all([_fetchStrategy(), _fetchHomeSummary()]);
            _renderHomeSummary();
        } else if (_activePage === 'strategy') {
            await _fetchStrategy();
        } else if (_activePage === 'trades') {
            if (_tradesActiveSubTab === 'summary') {
                await _fetchCumulative();
            } else if (_tradesActiveSubTab === 'assets') {
                await _fetchAssets();
            } else {
                const listId = _tradesActiveSubTab === 'fills' ? 'trades-fills-list' : 'trades-pnl-list';
                const list   = document.getElementById(listId);
                if (!list || !list.innerHTML.trim()) await _fetchTradesActive();
            }
        } else if (_activePage === 'settings') {
            await _fetchSettings();
        }
        const _n = new Date();
        const _p2 = v => String(v).padStart(2, '0');
        _setEl('last-updated', `갱신 ${_p2(_n.getHours())}:${_p2(_n.getMinutes())}:${_p2(_n.getSeconds())}`);
    } catch (err) {
        console.error('[CryptoSplit] fetch error:', err);
    }
}

// ── 홈: 코인 카드(가격+상태+제어) ─────────────────────────────────────────────
// 홈은 전략현황이 쓰던 것과 동일한 /api/strategy를 소스로 삼는다 — 가격/실행
// 상태/차수/트리거를 홈과 전략현황 두 곳에서 따로 조회하던 중복을 없앤다.
// 실제 카드 렌더링은 _renderStratMonitor()/_makeStratMonitorCard()가 담당.

async function _fetchHomeSummary() {
    try {
        _homeToday = await _fetchJson(API.todayPnl);
    } catch (err) {
        console.error('[CryptoSplit] home summary error:', err);
    }
}

function _renderHomeSummary() {
    const t = _homeToday;
    _setEl('home-sum-buy',  t ? _fmt(t.total_buy)  : '-');
    _setEl('home-sum-sell', t ? _fmt(t.total_sell) : '-');

    const pnlEl = document.getElementById('home-sum-pnl');
    if (pnlEl) {
        const symbols = _stratData?.symbols || [];
        const todayTotal = symbols.reduce((sum, x) => sum + (x.today_net_pnl || 0), 0);
        pnlEl.textContent = `${_sign(todayTotal)}${Math.round(todayTotal).toLocaleString()}원`;
        pnlEl.className = `cs-hero-pnl ${_colorClass(todayTotal)}`;
    }

    const runEl = document.getElementById('home-running-count');
    if (runEl && _stratData) {
        const n = (_stratData.symbols || []).filter(x => x.running).length;
        runEl.textContent = n > 0 ? `${n}종목 가동 중` : '가동 중인 종목 없음';
        const dot = runEl.previousElementSibling;
        if (dot) dot.style.background = n > 0 ? '' : 'var(--cs-muted)';
    }
}

async function _toggleBulkEnabled(symbol, enabled) {
    try {
        const resp = await _apiFetch(API.bulkEnabled, {
            method:  'POST',
            body:    JSON.stringify({ symbol, enabled }),
        });
        const data = await resp.json();
        _showAlert(data.message || `${symbol} 전체제어 ${enabled ? 'ON' : 'OFF'}`,
                   data.ok ? 'success' : 'warning');
    } catch {
        _showAlert('전체제어 설정 변경 실패', 'danger');
    }
}

function _setReauthVisible(show) {
    const row = document.getElementById('confirm-reauth-row');
    const inp = document.getElementById('confirm-reauth-input');
    if (row) row.style.display = show ? '' : 'none';
    if (inp) inp.value = '';
}

function _reauthPassword() {
    return document.getElementById('confirm-reauth-input')?.value || '';
}

function _confirmBulk(action) {
    _resetPending();
    _pendingBulk = action;
    if (action === 'stop') {
        _setEl('modalTitle', '전체 중지 확인');
        _setEl('modalBody',  '전체 제어 ON 종목의 자동매매를 모두 중지하시겠습니까?\n미체결 주문이 취소됩니다. (OFF 종목 제외)');
        document.getElementById('confirmBtn').className = 'cs-btn cs-btn-danger';
    } else {
        _setEl('modalTitle', '전체 가동 확인');
        _setEl('modalBody',  '전체 제어 ON 종목을 모두 재시작(이전 상태 복원)하시겠습니까?\n(OFF 종목 제외)');
        document.getElementById('confirmBtn').className = 'cs-btn cs-btn-success';
    }
    _setReauthVisible(true);
    _showModal(_modal, document.getElementById('confirmModal'));
}

// ── 탭 2: 누적손익 ────────────────────────────────────────────────────────────

async function _fetchCumulative() {
    const p = new URLSearchParams({ days: _pnlPeriod });
    if (_pnlSymbol) p.set('symbol', _pnlSymbol);
    const data = await _fetchJson(`${API.cumulative}?${p}`);
    _renderCumulative(data);
    await _fetchPnlChart();
}

async function _fetchPnlChart() {
    try {
        const sp = _pnlSymbol ? `&symbol=${_pnlSymbol}` : '';
        const [daily, stats, hourly, weekday, cmp14] = await Promise.all([
            _fetchJson(`${API.pnlDaily}?days=${_pnlPeriod}${sp}`),
            _fetchJson(`${API.pnlStats}?days=${_pnlPeriod}${sp}`),
            _fetchJson(`${API.pnlHourly}?days=${_pnlPeriod}${sp}`),
            _fetchJson(`${API.pnlWeekday}?days=${_pnlPeriod}${sp}`),
            _fetchJson(`${API.pnlDaily}?days=14${sp}`),
        ]);
        _renderPnlStats(stats);
        _renderPnlChart(daily);
        _lastHourlyData  = hourly;
        _lastWeekdayData = weekday;
        _renderDistChart();
        _renderPnlComparison(cmp14);
    } catch (err) {
        console.error('[CryptoSplit] pnl chart error:', err);
    }
}

function _renderPnlStats(data) {
    const o    = (data && data.overall) || {};
    const days = data.days || 30;

    // 일평균손익
    const dailyPnlEl = document.getElementById('stat-daily-pnl');
    if (dailyPnlEl) {
        const a = o.daily_avg_pnl ?? 0;
        dailyPnlEl.textContent = `${_sign(a)}${Math.round(a).toLocaleString()}원`;
        dailyPnlEl.className   = `cs-stat-value ${_colorClass(a)}`;
    }
    _setEl('stat-daily-pnl-sub', `기간 ${days}일 기준`);

    // 일 완료횟수
    _setEl('stat-daily-cycles',     `${Number(o.daily_cycles ?? 0).toFixed(1)}회`);
    _setEl('stat-daily-cycles-sub', `총 ${o.total_trades ?? 0}회 완료`);

    // 평균손익 (유지)
    const avgEl = document.getElementById('stat-avg-pnl');
    if (avgEl) {
        const a = o.avg_pnl ?? 0;
        avgEl.textContent = `${_sign(a)}${Math.round(a).toLocaleString()}원`;
        avgEl.className    = `cs-stat-value ${_colorClass(a)}`;
    }
    const totalEl = document.getElementById('stat-total-pnl');
    if (totalEl) {
        const t = o.total_pnl ?? 0;
        totalEl.textContent = `누적 ${_sign(t)}${Math.round(t).toLocaleString()}원`;
    }

    // 총 거래수 (유지)
    _setEl('stat-total-trades', `${o.total_trades ?? 0}회`);
    const best  = o.best_trade  ?? 0;
    const worst = o.worst_trade ?? 0;
    _setEl('stat-bestworst',
        `최고 ${_sign(best)}${Math.round(best).toLocaleString()} / 최저 ${Math.round(worst).toLocaleString()}`);
}

function _renderPnlComparison(data) {
    const totals = data?.total || [];
    const n = totals.length;

    const todayVal = n >= 1 ? totals[n - 1] : null;
    const yestVal  = n >= 2 ? totals[n - 2] : null;

    const todayEl     = document.getElementById('pnl-cmp-today');
    const todayDiffEl = document.getElementById('pnl-cmp-today-diff');
    if (todayEl && todayVal !== null) {
        todayEl.textContent = `${_sign(todayVal)}${Math.round(todayVal).toLocaleString()}원`;
        todayEl.className   = `cs-compare-value ${_colorClass(todayVal)}`;
    }
    if (todayDiffEl) {
        if (yestVal !== null) {
            const diff = todayVal - yestVal;
            todayDiffEl.textContent = `전일 대비 ${diff >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(diff)).toLocaleString()}원`;
            todayDiffEl.className   = `cs-compare-diff ${_colorClass(diff)}`;
        } else {
            todayDiffEl.textContent = '전일 데이터 없음';
            todayDiffEl.className   = 'cs-compare-diff cs-neutral';
        }
    }

    const thisWeek  = totals.slice(Math.max(0, n - 7)).reduce((a, b) => a + b, 0);
    const weekEl     = document.getElementById('pnl-cmp-week');
    const weekDiffEl = document.getElementById('pnl-cmp-week-diff');
    if (weekEl) {
        weekEl.textContent = `${_sign(thisWeek)}${Math.round(thisWeek).toLocaleString()}원`;
        weekEl.className   = `cs-compare-value ${_colorClass(thisWeek)}`;
    }
    if (weekDiffEl) {
        if (n >= 14) {
            const lastWeek = totals.slice(n - 14, n - 7).reduce((a, b) => a + b, 0);
            const diff     = thisWeek - lastWeek;
            weekDiffEl.textContent = `전주 대비 ${diff >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(diff)).toLocaleString()}원`;
            weekDiffEl.className   = `cs-compare-diff ${_colorClass(diff)}`;
        } else {
            weekDiffEl.textContent = '전주 데이터 없음';
            weekDiffEl.className   = 'cs-compare-diff cs-neutral';
        }
    }
}

function _renderPnlChart(data) {
    const canvas = document.getElementById('pnl-daily-chart');
    if (!canvas || typeof Chart === 'undefined' || !data) return;

    const css        = getComputedStyle(document.documentElement);
    const profit     = (css.getPropertyValue('--cs-profit')|| '#DA3439').trim();
    const loss       = (css.getPropertyValue('--cs-loss')  || '#2B64E0').trim();
    const accent     = (css.getPropertyValue('--cs-gold')  || '#F2A900').trim();
    const muted      = (css.getPropertyValue('--cs-muted') || '#6B7684').trim();
    const border     = (css.getPropertyValue('--cs-border')|| '#E5E8EB').trim();

    const labels     = (data.labels || []).map(d => d.slice(5));  // MM-DD
    const totals     = data.total || [];
    const cumulative = data.cumulative || [];
    const barColors  = totals.map(v => (v >= 0 ? profit : loss));

    if (_pnlChart) {
        _pnlChart.data.labels                = labels;
        _pnlChart.data.datasets[0].data      = totals;
        _pnlChart.data.datasets[0].backgroundColor = barColors;
        _pnlChart.data.datasets[1].data      = cumulative;
        _pnlChart.update();
        return;
    }

    _pnlChart = new Chart(canvas, {
        data: {
            labels,
            datasets: [
                {
                    type: 'bar',
                    label: '일별손익',
                    data: totals,
                    backgroundColor: barColors,
                    yAxisID: 'y',
                    order: 2,
                },
                {
                    type: 'line',
                    label: '누적손익',
                    data: cumulative,
                    borderColor: accent,
                    backgroundColor: accent,
                    borderWidth: 2,
                    pointRadius: 0,
                    tension: 0.25,
                    yAxisID: 'y1',
                    order: 1,
                },
            ],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { labels: { color: muted, boxWidth: 12, font: { size: 11 } } },
                tooltip: {
                    callbacks: {
                        label: (ctx) => `${ctx.dataset.label}: ${Math.round(ctx.parsed.y).toLocaleString()}원`,
                    },
                },
            },
            scales: {
                x:  { ticks: { color: muted, maxRotation: 0, autoSkip: true, maxTicksLimit: 8, font: { size: 10 } },
                      grid: { display: false } },
                y:  { position: 'left',  ticks: { color: muted, font: { size: 10 },
                          callback: (v) => `${(v / 1000).toFixed(0)}k` },
                      grid: { color: border } },
                y1: { position: 'right', ticks: { color: accent, font: { size: 10 },
                          callback: (v) => `${(v / 1000).toFixed(0)}k` },
                      grid: { display: false } },
            },
        },
    });
}

const WEEKDAY_LABELS = ['월', '화', '수', '목', '금', '토', '일'];

function _renderDistChart() {
    const data = _hourlyChartMode === 'weekday' ? _lastWeekdayData : _lastHourlyData;
    const canvas = document.getElementById('pnl-hourly-chart');
    if (!canvas || typeof Chart === 'undefined' || !data) return;

    _setEl('dist-chart-title', _hourlyChartMode === 'weekday' ? '요일별 평균손익 분포' : '시간대별 평균손익 분포');

    const css    = getComputedStyle(document.documentElement);
    const profit = (css.getPropertyValue('--cs-profit') || '#DA3439').trim();
    const loss   = (css.getPropertyValue('--cs-loss')   || '#2B64E0').trim();
    const muted  = (css.getPropertyValue('--cs-muted')  || '#6B7684').trim();
    const border = (css.getPropertyValue('--cs-border') || '#E5E8EB').trim();

    const labels = _hourlyChartMode === 'weekday'
        ? (data.weekdays || []).map(w => WEEKDAY_LABELS[w] ?? w)
        : (data.hours    || []).map(h => `${h}시`);
    const pnls      = data.avg_pnl || [];
    const barColors = pnls.map(v => (v >= 0 ? profit : loss));

    _distTradeCounts = data.trade_counts || [];

    if (_pnlHourlyChart) {
        _pnlHourlyChart.data.labels = labels;
        _pnlHourlyChart.data.datasets[0].label = _hourlyChartMode === 'weekday' ? '요일별 평균손익' : '시간대별 평균손익';
        _pnlHourlyChart.data.datasets[0].data = pnls;
        _pnlHourlyChart.data.datasets[0].backgroundColor = barColors;
        _pnlHourlyChart.update();
        return;
    }

    _pnlHourlyChart = new Chart(canvas, {
        type: 'bar',
        data: {
            labels,
            datasets: [{
                label: _hourlyChartMode === 'weekday' ? '요일별 평균손익' : '시간대별 평균손익',
                data: pnls,
                backgroundColor: barColors,
            }],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: (ctx) => `${Math.round(ctx.parsed.y).toLocaleString()}원`,
                        afterLabel: (ctx) => {
                            const cnt = _distTradeCounts[ctx.dataIndex] || 0;
                            return cnt > 0 ? `완료 ${cnt}회` : '';
                        },
                    },
                },
            },
            scales: {
                x: { ticks: { color: muted, font: { size: 10 } }, grid: { display: false } },
                y: { ticks: { color: muted, font: { size: 10 },
                         // 평균손익은 수백~수천 원 단위라 1천 단위로 반올림하면 같은 눈금이
                         // 반복된다 — 1만 원 미만은 원 단위 그대로 보여 준다
                         callback: (v) => (Math.abs(v) >= 10000 ? `${(v / 1000).toFixed(0)}k` : v.toLocaleString()) },
                     grid: { color: border } },
            },
        },
    });
}

function _renderCumulative(data) {
    if (!data) return;
    const s = data.summary || {};

    _setEl('pnl-total-buy',  _fmt(s.total_buy));
    _setEl('pnl-total-sell', _fmt(s.total_sell));
    _setEl('pnl-total-fee',  `-${_fmt(s.fee || 0)}`);
    _setEl('pnl-total-points', `+${_fmt(s.points || 0)}`);

    const pnlEl = document.getElementById('pnl-total-pnl');
    if (pnlEl) {
        const p = s.realized_pnl ?? 0;
        const r = s.pct ?? 0;
        pnlEl.textContent = `${_sign(p)}${Math.round(p).toLocaleString()}원(${_sign(r)}${r.toFixed(2)}%)`;
        pnlEl.className   = `cs-summary-value ${_colorClass(p)}`;
    }

    const list = document.getElementById('pnl-symbol-list');
    if (!list) return;

    // 표시 순서 고정 (BTC → ETH → XRP → USDT)
    const order  = ['BTC', 'ETH', 'XRP', 'USDT'];
    const sorted = [...(data.symbols || [])].sort(
        (a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol)
    );

    sorted.forEach(sym => {
        let card = document.getElementById(`pnl-card-${sym.symbol}`);
        if (!card) {
            card = _makePnlCard(sym.symbol);
        }
        list.appendChild(card);  // 항상 재배치하여 순서 유지
        _setEl(`pnl-card-${sym.symbol}-buy`,  _fmt(sym.total_buy));
        _setEl(`pnl-card-${sym.symbol}-sell`, _fmt(sym.total_sell));

        const pnlEl = document.getElementById(`pnl-card-${sym.symbol}-pnl`);
        if (pnlEl) {
            const p = sym.realized_pnl ?? 0;
            const r = sym.pct ?? 0;
            pnlEl.textContent = `${_sign(p)}${Math.round(p).toLocaleString()}원(${_sign(r)}${r.toFixed(2)}%)`;
            pnlEl.className   = `cs-card-value ${_colorClass(p)}`;
        }
    });
}

function _makePnlCard(sym) {
    const meta = COIN_META[sym] || { name: sym, letter: sym.slice(0, 3), css: '' };
    const card = document.createElement('div');
    card.id    = `pnl-card-${sym}`;
    card.className = 'cs-symbol-card';
    card.innerHTML = `
        <div class="cs-symbol-card-header">
            ${_coinIconHtml(sym, meta)}
            <span class="cs-symbol-card-title">${meta.name}(${sym})</span>
        </div>
        <div class="cs-symbol-card-body">
            <div class="cs-card-row">
                <span class="cs-card-label">총 매수금액</span>
                <span class="cs-card-value" id="pnl-card-${sym}-buy">-</span>
            </div>
            <div class="cs-card-row">
                <span class="cs-card-label">총 매도금액</span>
                <span class="cs-card-value" id="pnl-card-${sym}-sell">-</span>
            </div>
            <div class="cs-card-row">
                <span class="cs-card-label">실현손익/수익률</span>
                <span class="cs-card-value" id="pnl-card-${sym}-pnl">-</span>
            </div>
        </div>`;
    return card;
}

// ── 탭 4: 거래소자산 ─────────────────────────────────────────────────────────

async function _fetchAssets() {
    try {
        const data = await _fetchJson(API.assets);
        _renderAssets(data);
    } catch (err) {
        _setEl('assets-total',     '조회 실패');
        _setEl('assets-krw-total', '—');
        _setEl('assets-krw-avail', '—');
        console.error('[CryptoSplit] assets fetch error:', err);
    }
}

function _renderAssets(data) {
    if (!data || data.error) {
        _setEl('assets-total', data?.error ? `오류: ${data.error}` : '조회 실패');
        _setEl('assets-krw-total', '—');
        _setEl('assets-krw-avail', '—');
        return;
    }

    _setEl('assets-total',     _fmt(data.total_assets));
    _setEl('assets-krw-total', _fmt(data.krw_total));
    _setEl('assets-krw-avail', _fmt(data.krw_available));

    const pts    = data.bithumb_points ?? 0;
    const ptsRow = document.getElementById('assets-points-row');
    if (ptsRow) ptsRow.style.display = pts > 0 ? '' : 'none';
    _setEl('assets-points', pts > 0 ? Math.round(pts).toLocaleString() + ' P' : '-');

    const list = document.getElementById('asset-coin-list');
    if (!list) return;

    (data.coins || []).forEach(coin => {
        const sym  = coin.symbol;
        let card   = document.getElementById(`asset-coin-${sym}`);
        if (!card) {
            card = _makeAssetCoinCard(sym);
            list.appendChild(card);
        }
        _updateCoinCard(coin);
    });
}

async function _fetchAssetHistory() {
    try {
        const data = await _fetchJson(`${API.assetsHistory}?days=${_assetsPeriod}`);
        _renderAssetHistory(data);
    } catch (err) {
        console.error('[CryptoSplit] asset history fetch error:', err);
    }
}

function _renderAssetHistory(data) {
    const totals = data?.total_assets || [];
    const n = totals.length;

    const todayDiffEl = document.getElementById('assets-cmp-today-diff');
    if (todayDiffEl) {
        if (n >= 2) {
            const diff = totals[n - 1] - totals[n - 2];
            todayDiffEl.textContent = `${diff >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(diff)).toLocaleString()}원`;
            todayDiffEl.className   = `cs-compare-diff ${_colorClass(diff)}`;
        } else {
            todayDiffEl.textContent = '전일 데이터 없음';
            todayDiffEl.className   = 'cs-compare-diff cs-neutral';
        }
    }

    const weekDiffEl = document.getElementById('assets-cmp-week-diff');
    if (weekDiffEl) {
        if (n >= 8) {
            const diff = totals[n - 1] - totals[n - 8];
            weekDiffEl.textContent = `${diff >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(diff)).toLocaleString()}원`;
            weekDiffEl.className   = `cs-compare-diff ${_colorClass(diff)}`;
        } else {
            weekDiffEl.textContent = '전주 데이터 없음';
            weekDiffEl.className   = 'cs-compare-diff cs-neutral';
        }
    }

    _renderAssetHistoryChart(data);
}

function _renderAssetHistoryChart(data) {
    const canvas = document.getElementById('assets-history-chart');
    if (!canvas || typeof Chart === 'undefined' || !data) return;

    const css    = getComputedStyle(document.documentElement);
    const accent = (css.getPropertyValue('--cs-gold')   || '#F2A900').trim();
    const muted  = (css.getPropertyValue('--cs-muted')  || '#6B7684').trim();
    const border = (css.getPropertyValue('--cs-border') || '#E5E8EB').trim();

    const labels = (data.labels || []).map(d => d.slice(5));  // MM-DD
    const totals = data.total_assets || [];

    if (totals.length === 0) {
        if (_assetsHistoryChart) { _assetsHistoryChart.destroy(); _assetsHistoryChart = null; }
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = muted;
        ctx.font = '13px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('아직 쌓인 스냅샷이 없습니다(매일 23:59 자동 기록)', canvas.width / 2, canvas.height / 2);
        return;
    }

    if (_assetsHistoryChart) {
        _assetsHistoryChart.data.labels           = labels;
        _assetsHistoryChart.data.datasets[0].data = totals;
        _assetsHistoryChart.update();
        return;
    }

    _assetsHistoryChart = new Chart(canvas, {
        type: 'line',
        data: {
            labels,
            datasets: [{
                label: '총보유자산',
                data: totals,
                borderColor: accent,
                backgroundColor: `${accent}22`,
                borderWidth: 2,
                pointRadius: 0,
                pointHoverRadius: 4,
                tension: 0.25,
                fill: true,
            }],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: (ctx) => `${Math.round(ctx.parsed.y).toLocaleString()}원`,
                    },
                },
            },
            scales: {
                x: { ticks: { color: muted, maxRotation: 0, autoSkip: true, maxTicksLimit: 8, font: { size: 10 } },
                     grid: { display: false } },
                y: { ticks: { color: muted, font: { size: 10 },
                         callback: (v) => `${(v / 10000).toFixed(0)}만` },
                     grid: { color: border } },
            },
        },
    });
}

function _makeAssetCoinCard(sym) {
    const meta = COIN_META[sym] || { name: sym, letter: sym.slice(0, 3), css: '' };
    const card = document.createElement('div');
    card.id    = `asset-coin-${sym}`;
    card.className = 'cs-asset-coin-card';
    card.innerHTML = `
        <div class="cs-asset-coin-header">
            ${_coinIconHtml(sym, meta)}
            <span class="cs-asset-coin-title">${sym}</span>
        </div>
        <div class="cs-asset-coin-body">
            <div class="cs-card-row">
                <span class="cs-card-label">총 보유수량</span>
                <span class="cs-card-value" id="asset-${sym}-qty">-</span>
            </div>
            <div class="cs-card-row">
                <span class="cs-card-label">매수평균가</span>
                <div class="cs-avg-price-wrapper">
                    <span class="cs-card-value" id="asset-${sym}-avg">-</span>
                    <button class="cs-edit-price-btn" id="asset-${sym}-editbtn" data-symbol="${sym}" title="직접 입력" style="display:none">✏</button>
                </div>
            </div>
            <div class="cs-inline-edit" id="asset-${sym}-edit" style="display:none">
                <input type="number" id="asset-${sym}-input" placeholder="평균매수가 (원)" min="0">
                <button class="cs-save-price-btn" data-symbol="${sym}">저장</button>
                <button class="cs-cancel-price-btn" data-symbol="${sym}">취소</button>
            </div>
            <div class="cs-card-row">
                <span class="cs-card-label">매수금액</span>
                <span class="cs-card-value" id="asset-${sym}-cost">-</span>
            </div>
            <div class="cs-card-row">
                <span class="cs-card-label">평가금액</span>
                <span class="cs-card-value" id="asset-${sym}-eval">-</span>
            </div>
            <div class="cs-card-row">
                <span class="cs-card-label">평가손익</span>
                <span class="cs-card-value" id="asset-${sym}-pnl">-</span>
            </div>
        </div>`;
    return card;
}

function _updateCoinCard(coin) {
    const sym = coin.symbol;
    _setEl(`asset-${sym}-qty`,  coin.quantity % 1 === 0
        ? coin.quantity.toLocaleString()
        : coin.quantity.toFixed(8).replace(/\.?0+$/, ''));
    _setEl(`asset-${sym}-avg`,  _fmt(coin.avg_buy_price));
    _setEl(`asset-${sym}-cost`, _fmt(coin.cost));
    _setEl(`asset-${sym}-eval`, _fmt(coin.eval));

    const pnlEl = document.getElementById(`asset-${sym}-pnl`);
    if (pnlEl) {
        const p = coin.unrealized_pnl ?? 0;
        const r = coin.pct ?? 0;
        pnlEl.textContent = `${_sign(p)}${Math.round(p).toLocaleString()}원(${_sign(r)}${r.toFixed(2)}%)`;
        pnlEl.className   = `cs-card-value ${_colorClass(p)}`;
    }

    const editBtn = document.getElementById(`asset-${sym}-editbtn`);
    if (editBtn) {
        editBtn.style.display = coin.editable ? '' : 'none';
        editBtn.style.color   = coin.manual_avg_price > 0 ? 'var(--cs-accent)' : '';
        editBtn.dataset.manualPrice = coin.manual_avg_price || 0;
    }
}

function _openPriceEdit(sym) {
    const editEl = document.getElementById(`asset-${sym}-edit`);
    if (!editEl) return;
    editEl.style.display = '';
    const editBtn = document.getElementById(`asset-${sym}-editbtn`);
    const input   = document.getElementById(`asset-${sym}-input`);
    if (input && editBtn && Number(editBtn.dataset.manualPrice) > 0) {
        input.value = editBtn.dataset.manualPrice;
    }
    if (input) { input.focus(); input.select(); }
}

function _closePriceEdit(sym) {
    const editEl = document.getElementById(`asset-${sym}-edit`);
    if (editEl) editEl.style.display = 'none';
}

async function _savePriceEdit(sym) {
    const input = document.getElementById(`asset-${sym}-input`);
    if (!input) return;
    const price = parseFloat(input.value);
    if (!price || price <= 0) return;

    try {
        const resp = await _apiFetch(API.manualPrice, {
            method:  'POST',
            body:    JSON.stringify({ symbol: sym, avg_buy_price: price }),
        });
        if (!resp.ok) throw new Error('저장 실패');
        const coin = await resp.json();
        _updateCoinCard(coin);
        _closePriceEdit(sym);
    } catch (err) {
        console.error('[CryptoSplit] manual price save error:', err);
    }
}

// ── 모달 (기존 로직 유지) ─────────────────────────────────────────────────────

async function _openConfirm(symbol, action) {
    _resetPending();
    _setReauthVisible(false);
    // OFF 종목은 시작 차단 → ON 변경 안내 팝업
    if (action === 'start_resume' || action === 'start_fresh') {
        const sd = _stratData?.symbols?.find(s => s.symbol === symbol);
        if (sd && sd.bulk_enabled === false) {
            _pendingAction = _pendingSymbol = null;
            _setEl('modalTitle', `${symbol} 전체제어 OFF`);
            _setEl('modalBody',
                `${symbol} 종목이 전체제어 OFF 상태입니다.\n` +
                `홈에서 ${symbol}를 ON으로 변경한 뒤 시작해 주세요.`);
            const btn = document.getElementById('confirmBtn');
            if (btn) btn.className = 'cs-btn cs-btn-secondary';
            _showModal(_modal, document.getElementById('confirmModal'));
            return;
        }
    }
    if (action === 'start_resume') return _openGapCheck(symbol, false);
    if (action === 'start_fresh')  return _openGapCheck(symbol, true);
    if (action === 'reset') {
        _pendingAction = 'reset';
        _pendingSymbol = symbol;
        _setEl('modalTitle', `${symbol} 전략 초기화`);
        _setEl('modalBody',  `${symbol} 전략 상태를 초기화하시겠습니까?\n현재 차수와 기준가가 0으로 리셋됩니다.\n(거래 이력은 유지됩니다)`);
        document.getElementById('confirmBtn').className = 'cs-btn cs-btn-warning';
        _showModal(_modal, document.getElementById('confirmModal'));
        return;
    }
    _pendingAction = action;
    _pendingSymbol = symbol;
    // stop
    _setEl('modalTitle', '자동매매 중지 확인');
    _setEl('modalBody',  `${symbol} 자동매매를 중지하시겠습니까?\n미체결 주문이 자동으로 취소됩니다.`);
    document.getElementById('confirmBtn').className = 'cs-btn cs-btn-danger';
    _showModal(_modal, document.getElementById('confirmModal'));
}

async function _openGapCheck(symbol, isFresh) {
    const url = `${API.botGap}?symbol=${symbol}`;
    try {
        const data = await _fetchJson(url);
        if (data.gap > 0 && _gapModal) {
            _showGapModal(symbol, data, isFresh);
        } else {
            // 갭 없음 → 일반 확인 모달
            if (isFresh) {
                _pendingAction = 'start_fresh';
                _pendingSymbol = symbol;
                _setEl('modalTitle', '신규 시작 확인');
                _setEl('modalBody',  `${symbol} 신규 시작하시겠습니까?\n기존 진행 상태(차수/기준가)가 초기화됩니다.`);
            } else {
                _pendingAction = 'start_resume';
                _pendingSymbol = symbol;
                _setEl('modalTitle', '이어서 시작 확인');
                _setEl('modalBody',  `${symbol} 이어서 시작하시겠습니까?\n기존 차수와 기준가가 유지됩니다.`);
            }
            document.getElementById('confirmBtn').className = 'cs-btn cs-btn-success';
            _showModal(_modal, document.getElementById('confirmModal'));
        }
    } catch {
        // 오류 시 일반 확인 모달로 폴백
        if (isFresh) {
            _pendingAction = 'start_fresh';
            _pendingSymbol = symbol;
            _setEl('modalTitle', '신규 시작 확인');
            _setEl('modalBody',  `${symbol} 신규 시작하시겠습니까?\n기존 진행 상태(차수/기준가)가 초기화됩니다.`);
        } else {
            _pendingAction = 'start_resume';
            _pendingSymbol = symbol;
            _setEl('modalTitle', '이어서 시작 확인');
            _setEl('modalBody',  `${symbol} 이어서 시작하시겠습니까?\n기존 차수와 기준가가 유지됩니다.`);
        }
        document.getElementById('confirmBtn').className = 'cs-btn cs-btn-success';
        _showModal(_modal, document.getElementById('confirmModal'));
    }
}

let _gapIsFresh = false;

function _showGapModal(symbol, data, isFresh = false) {
    _gapSymbol  = symbol;
    _gapIsFresh = isFresh;
    const titleVerb = isFresh ? '신규 시작' : '이어서 시작';
    _setEl('gapModalTitle', `${symbol} ${titleVerb} — 가격 갭 감지`);
    _setEl('gapConfirmBtn', titleVerb);

    const levels   = data.levels || [];
    const preview  = levels.slice(0, 10);
    const extraCnt = levels.length - preview.length;

    const tableRows = preview.map(l =>
        `<tr>
            <td>${l.round_no}차</td>
            <td>${l.grid_price.toLocaleString()}원</td>
            <td>${l.quantity}</td>
            <td>${l.amount.toLocaleString()}원</td>
        </tr>`
    ).join('');
    const moreRow = extraCnt > 0
        ? `<tr><td colspan="4" class="cs-trade-empty">… 외 ${extraCnt}건 더</td></tr>`
        : '';

    const totalQty    = levels.reduce((sum, l) => sum + parseFloat(l.quantity || 0), 0);
    const totalQtyStr = parseFloat(totalQty.toFixed(8)).toString();
    const totalEstKrw = Math.round(totalQty * (data.current_price || 0));

    document.getElementById('gapModalBody').innerHTML = `
        <div class="cs-gap-summary">
            <div class="cs-gap-row">
                <span>전략 시작가</span>
                <span>${data.start_price.toLocaleString()}원</span>
            </div>
            <div class="cs-gap-row">
                <span>현재가</span>
                <span>${data.current_price.toLocaleString()}원</span>
            </div>
            <div class="cs-gap-row">
                <span>미매수 갭</span>
                <span class="cs-buy">${data.gap}개 차수${data.filled < data.gap ? ` (최대차수 도달로 ${data.filled}개만 처리)` : ''}</span>
            </div>
            <div class="cs-gap-row">
                <span>차수 변화</span>
                <span>${data.current_round}차 → ${data.current_round + data.filled}차</span>
            </div>
            ${levels.length > 0 ? `
            <div class="cs-gap-row">
                <span>가상채우기 필요 잔고</span>
                <span class="cs-buy">${totalQtyStr} ${symbol}<small style="color:var(--cs-muted);font-weight:400"> ≈ ${totalEstKrw.toLocaleString()}원</small></span>
            </div>` : ''}
        </div>

        <div class="cs-gap-mode-group">
            <label class="cs-gap-mode-btn active" id="gap-opt-virtual">
                <input type="radio" name="gapMode" value="virtual" checked>
                <div>
                    <strong>🔮 가상 채우기<span class="cs-badge-rec">권장</span></strong>
                    <div class="cs-gap-mode-desc">
                        그리드 가격 기준으로 ${data.filled}개 차수 기록을 생성합니다.<br>
                        실제 매수 없이 수량·손익 정합성을 유지합니다.<br>
                        ⚠ 위 필요 잔고만큼 코인이 지갑에 있어야 매도가 가능합니다.
                    </div>
                </div>
            </label>
            <label class="cs-gap-mode-btn" id="gap-opt-real">
                <input type="radio" name="gapMode" value="real">
                <div>
                    <strong>📈 실제 캐치업</strong>
                    <div class="cs-gap-mode-desc">
                        현재가(${data.current_price.toLocaleString()}원)로 실제 매수를 실행합니다.<br>
                        KRW 잔고와 catchup_max 설정이 적용됩니다.<br>
                        ${isFresh ? '코인 잔고 없이 새로 시작하는 경우에 적합합니다.' : ''}
                    </div>
                </div>
            </label>
        </div>

        ${levels.length > 0 ? `
        <div class="cs-gap-preview-title">가상 채우기 예상 내역</div>
        <div class="cs-trades-table-wrap">
            <table class="cs-trade-table">
                <thead>
                    <tr><th>차수</th><th>그리드 매수가</th><th>수량</th><th>금액</th></tr>
                </thead>
                <tbody>${tableRows}${moreRow}</tbody>
            </table>
        </div>` : ''}
    `;

    // 라디오 버튼 active 토글
    document.getElementById('gapModalBody').querySelectorAll('input[name="gapMode"]').forEach(radio => {
        radio.addEventListener('change', () => {
            document.querySelectorAll('.cs-gap-mode-btn').forEach(btn => btn.classList.remove('active'));
            radio.closest('.cs-gap-mode-btn').classList.add('active');
        });
    });

    _showModal(_gapModal, document.getElementById('gapModal'));
}

async function _executeGapAction() {
    if (!_gapSymbol) return;
    const mode    = document.querySelector('input[name="gapMode"]:checked')?.value || 'virtual';
    const symbol  = _gapSymbol;
    const isFresh = _gapIsFresh;
    _gapSymbol    = null;
    _gapIsFresh   = false;
    _gapModal.hide();

    const body = { symbol };
    if (isFresh) body.fresh = true;
    if (mode === 'virtual') body.virtual_catchup = true;

    try {
        const resp = await _apiFetch(API.start, {
            method:  'POST',
            body:    JSON.stringify(body),
        });
        const data = await resp.json();
        _showAlert(data.message, data.ok ? 'success' : 'warning');
        if (_activePage === 'strategy') await _fetchStrategy();
    } catch {
        _showAlert('요청 처리 중 오류가 발생했습니다.', 'danger');
    }
}

async function _executeAction() {
    // 범용 확인 처리 (전략/설정 저장 등)
    if (_pendingConfirmFn) {
        const fn = _pendingConfirmFn;
        _pendingConfirmFn = null;
        _modal.hide();
        await fn();
        return;
    }

    // 삭제 확인 처리
    if (_pendingDeleteFn) {
        const fn = _pendingDeleteFn;
        _pendingDeleteFn = null;
        _modal.hide();
        await fn();
        return;
    }

    // 시작가 재조정 확인 처리
    if (_pendingRebaseFn) {
        const fn = _pendingRebaseFn;
        _pendingRebaseFn = null;
        _modal.hide();
        await fn();
        return;
    }

    // 전체 가동/중지 처리
    if (_pendingBulk) {
        const act = _pendingBulk;
        const reauth = _reauthPassword();
        _pendingBulk = null;
        _modal.hide();
        const url = act === 'stop' ? API.stopAll : API.startAll;
        try {
            const resp = await _apiFetch(url, {
                method: 'POST',
                body: JSON.stringify({ _reauth_password: reauth }),
            });
            const data = await resp.json();
            if (data.error === 'reauth_required') {
                _showAlert(data.message || '비밀번호를 다시 확인해주세요.', 'danger');
                return;
            }
            let msg;
            if (act === 'stop') {
                msg = (data.stopped && data.stopped.length)
                    ? `전체 중지: ${data.stopped.join(', ')}` : '중지할 봇이 없습니다.';
            } else {
                const parts = [];
                if (data.resumed && data.resumed.length) parts.push(`재시작: ${data.resumed.join(', ')}`);
                if (data.skipped && data.skipped.length) parts.push(`제외(OFF): ${data.skipped.join(', ')}`);
                msg = parts.length ? parts.join(' / ') : '재시작할 봇이 없습니다.';
            }
            _showAlert(msg, 'success');
            await _fetchStrategy();
        } catch {
            _showAlert('요청 처리 중 오류가 발생했습니다.', 'danger');
        }
        return;
    }

    if (!_pendingAction || !_pendingSymbol) { _modal.hide(); return; }
    const action = _pendingAction;
    const symbol = _pendingSymbol;
    _pendingAction = _pendingSymbol = null;
    _modal.hide();

    const isStop  = action === 'stop';
    const isReset = action === 'reset';
    const url     = isStop ? API.stop : isReset ? API.reset : API.start;
    const body    = { symbol };
    if (action === 'start_fresh') body.fresh = true;

    try {
        const resp = await _apiFetch(url, {
            method:  'POST',
            body:    JSON.stringify(body),
        });
        const data = await resp.json();
        _showAlert(data.message, data.ok ? 'success' : 'warning');
        if (_activePage === 'strategy') await _fetchStrategy();
    } catch {
        _showAlert('요청 처리 중 오류가 발생했습니다.', 'danger');
    }
}

// ── 유틸 ──────────────────────────────────────────────────────────────────────

// 버튼을 누른 순간부터 요청이 끝날 때까지 잠그고 진행 중임을 보여준다.
// 응답이 1~2초 걸리는 동안 아무 반응이 없으면 사용자는 "안 눌렸다"고 생각하고
// 다시 누르는데, 그 두 번째 클릭이 중복 요청이 되거나 모달 전환과 겹쳐
// 오히려 아무 일도 일어나지 않는 경우가 있었다.
async function _busy(el, fn) {
    if (!el) return fn();
    if (el.dataset.csBusy === '1') return;   // 처리 중 — 연타 무시
    el.dataset.csBusy = '1';
    el.classList.add('is-busy');
    const wasDisabled = el.disabled;
    el.disabled = true;
    try {
        return await fn();
    } finally {
        delete el.dataset.csBusy;
        el.classList.remove('is-busy');
        el.disabled = wasDisabled;
    }
}

// 클릭 핸들러를 _busy로 감싸 등록하는 헬퍼
function _onClickBusy(id, fn) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', () => _busy(el, () => fn(el)));
    return el;
}

// 부트스트랩 모달은 닫히는 애니메이션(약 0.15초) 중에 show()를 호출하면 무시한다.
// "확인 → 다음 모달" 같은 연속 전환에서 두 번째 모달이 안 뜨는 원인이었다.
function _watchModal(el) {
    if (!el) return;
    el.addEventListener('hide.bs.modal',   () => { el.dataset.csHiding = '1'; });
    el.addEventListener('hidden.bs.modal', () => { delete el.dataset.csHiding; });
}

function _showModal(inst, el) {
    if (!inst || !el) return;
    if (el.dataset.csHiding) {   // 닫히는 중 — 완전히 닫힌 뒤에 연다
        el.addEventListener('hidden.bs.modal', () => inst.show(), { once: true });
        return;
    }
    if (el.classList.contains('show')) return;  // 이미 열려 있음
    inst.show();
}

// 확인 모달에 물려 있던 이전 작업을 전부 비운다. 모달을 닫기만 하고 취소한
// 경우 콜백이 남아 있다가 다음에 연 전혀 다른 확인에서 실행될 수 있어서,
// 모달을 여는 쪽에서 항상 먼저 비운다.
function _resetPending() {
    _pendingAction = _pendingSymbol = null;
    _pendingBulk = null;
    _pendingDeleteFn = _pendingRebaseFn = _pendingConfirmFn = null;
}

// 범용 확인 모달 — 전략/설정 저장처럼 "확인 후 실행"이 필요한 모든 곳에서 사용
function _confirmThen({ title, body, btnClass = 'cs-btn cs-btn-primary', onOk }) {
    _resetPending();
    _setEl('modalTitle', title);
    _setEl('modalBody',  body);
    const btn = document.getElementById('confirmBtn');
    if (btn) btn.className = btnClass;
    _setReauthVisible(false);
    _pendingConfirmFn = onOk;
    _showModal(_modal, document.getElementById('confirmModal'));
}

// 변경 내역 목록([라벨, 이전값, 새값][])을 확인 모달 본문 문자열로 만든다
function _changeLines(changes) {
    return changes.map(([label, from, to]) => `· ${label}: ${from} → ${to}`).join('\n');
}

// 상태 변경(POST/PUT/PATCH/DELETE) 요청 전용 — CSRF 토큰 자동 부여.
// 사용자가 누른 요청이 나가 있는 동안에는 폴링을 멈춰서(_userActions) 브라우저
// 연결이 폴링으로 막혀 버튼 응답이 늦어지는 일이 없게 한다.
function _apiFetch(url, opts = {}) {
    const headers = Object.assign(
        { 'Content-Type': 'application/json', 'X-CSRF-Token': _csrfToken },
        opts.headers || {},
    );
    _userActions += 1;
    return _fetchWithTimeout(url, Object.assign({}, opts, { headers }), FETCH_TIMEOUT.action)
        .finally(() => { _userActions = Math.max(0, _userActions - 1); });
}

// 응답이 오지 않는 요청을 끊는다. 예전엔 타임아웃이 없어서 서버 쪽 요청 하나가
// 매달리면 _pollPromise가 영원히 안 끝나 폴링·탭 전환이 통째로 멈췄고(전략 탭 무한
// 로딩), 사용자 요청이 매달리면 _userActions가 내려가지 않아 폴링이 계속 양보만 했다.
// 끊긴 요청은 브라우저 연결 슬롯(호스트당 6개)도 돌려준다.
function _fetchWithTimeout(url, opts, ms) {
    if (typeof AbortController === 'undefined') return fetch(url, opts);
    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    return fetch(url, Object.assign({}, opts, { signal: ctrl.signal }))
        .catch(err => {
            if (err && err.name === 'AbortError') {
                throw new Error('서버 응답이 지연되고 있습니다. 잠시 후 상태를 확인해주세요.');
            }
            throw err;
        })
        .finally(() => clearTimeout(timer));
}

async function _fetchJson(url, opts = null, timeoutMs = FETCH_TIMEOUT.read) {
    const res = await _fetchWithTimeout(url, opts || {}, timeoutMs);
    if (res.status === 401) {           // 세션 만료/미인증 → 로그인 페이지로
        location.href = '/login';
        throw new Error('unauthorized');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

function _setEl(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

function _showAlert(msg, type = 'info') {
    const container = document.getElementById('alert-container');
    if (!container) return;
    const div = document.createElement('div');
    div.className = `alert alert-${type} alert-dismissible fade show`;
    div.role = 'alert';
    div.innerHTML = `${msg}<button type="button" class="btn-close" data-bs-dismiss="alert" aria-label="닫기"></button>`;
    container.appendChild(div);
    setTimeout(() => div.remove(), 4000);
}

function _fmt(n) {
    if (n === null || n === undefined) return '-';
    return `${Math.round(n).toLocaleString()}원`;
}

function _sign(n) { return n >= 0 ? '+' : ''; }

function _colorClass(n) {
    if (n > 0) return 'cs-positive';
    if (n < 0) return 'cs-negative';
    return 'cs-neutral';
}

function _escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

// ── 전략현황 ──────────────────────────────────────────────────────────────────

async function _fetchStrategy() {
    const data = await _fetchJson(API.strategy);
    _stratData = data;
    _renderStrategy(data);
}

function _renderStrategy(data) {
    if (!data) return;
    const symbols = data.symbols || [];

    _initStratSymTabs(symbols);
    if (!_stratActiveSym && symbols.length > 0) _stratActiveSym = symbols[0].symbol;

    const symData = symbols.find(s => s.symbol === _stratActiveSym);
    if (symData) _renderStratSettings(symData);

    _renderStratMonitor(symbols);
}

// ── 설정 탭 ───────────────────────────────────────────────────────────────────

function _initStratSymTabs(symbols) {
    const c = document.getElementById('strat-sym-tabs');
    if (!c) return;
    if (c.children.length === 0) {
        symbols.forEach(s => {
            const btn = document.createElement('button');
            btn.className = 'cs-chip cs-chip-coin';
            btn.dataset.sym = s.symbol;
            const meta = COIN_META[s.symbol] || { name: s.symbol, letter: s.symbol.slice(0, 3), css: '' };
            btn.innerHTML = `${_coinIconHtml(s.symbol, meta)}<span>${s.symbol}</span>`;
            c.appendChild(btn);
        });
    }
    c.querySelectorAll('.cs-chip').forEach(b =>
        b.classList.toggle('active', b.dataset.sym === _stratActiveSym));
}

function _renderStratSettings(s) {
    const mode = s.trigger_mode || 'pct';

    if (!_stratModeUserSet) {
        document.querySelectorAll('#strat-mode-toggle .cs-mode-btn').forEach(b =>
            b.classList.toggle('active', b.dataset.mode === mode));
        _applyTriggerMode(mode);
    }

    if (!_stratInputsUserSet) {
        const triggerVal  = mode === 'pct' ? s.trigger_pct : s.trigger_krw;
        // 매도 간격은 "미설정"(매수와 동일 적용)과 "0"을 구분해야 하므로 raw 값이 없으면
        // 빈 칸으로 둔다 — 여기서 매수값을 채워넣으면 그대로 저장 시 %모드의 변동성
        // 자동조정(ATR) 추적이 멈춰버린다.
        const sellRaw = mode === 'pct' ? (s.trigger_pct_sell || 0) : (s.trigger_krw_sell || 0);
        const startPriceVal = s.start_price || '';
        const ids = { 'strat-input-trigger': triggerVal,
                      'strat-input-trigger-sell': sellRaw > 0 ? sellRaw : '',
                      'strat-input-rounds': s.max_rounds,
                      'strat-input-amount': s.order_amount,
                      'strat-input-start-price': startPriceVal };
        Object.entries(ids).forEach(([id, val]) => {
            const el = document.getElementById(id);
            // 폴링(3초)이 사용자가 지금 입력 중인 칸을 덮어쓰면 값이 되돌아간 것처럼
            // 보여 "저장이 안 먹는다"고 느끼게 된다 — 포커스 중인 칸은 건드리지 않는다.
            if (el && document.activeElement !== el) el.value = val;
        });
        const autoRebaseEl = document.getElementById('strat-input-auto-rebase');
        if (autoRebaseEl && document.activeElement !== autoRebaseEl)
            autoRebaseEl.checked = !!s.auto_rebase_enabled;
    }

    _updateStratCalc();
    if (_stratTableOpen) _calcAndRenderPriceTable();

    // 시작가 재조정 버튼 — 이미 매수가 진행된(차수>0) 경우에만 노출.
    // 차수 0이면 저장 버튼만으로 즉시 반영되므로 이 버튼이 필요 없다.
    const rebaseBtn = document.getElementById('strat-rebase-btn');
    if (rebaseBtn) rebaseBtn.style.display = (s.current_round > 0) ? '' : 'none';
}

function _applyTriggerMode(mode) {
    const inp     = document.getElementById('strat-input-trigger');
    const unit    = document.getElementById('strat-trigger-unit');
    const inpSell = document.getElementById('strat-input-trigger-sell');
    const unitSell = document.getElementById('strat-trigger-sell-unit');
    if (!inp) return;
    if (mode === 'pct') {
        inp.step = '0.1'; inp.min = '0.1'; inp.max = '10';
        if (unit) unit.textContent = '%';
        if (inpSell) { inpSell.step = '0.1'; inpSell.min = '0'; inpSell.max = '10'; }
        if (unitSell) unitSell.textContent = '%';
    } else {
        inp.step = '1000'; inp.min = '1'; inp.removeAttribute('max');
        if (unit) unit.textContent = '원';
        if (inpSell) { inpSell.step = '1000'; inpSell.min = '0'; inpSell.removeAttribute('max'); }
        if (unitSell) unitSell.textContent = '원';
    }
}

function _updateStratCalc() {
    const rounds     = parseInt(document.getElementById('strat-input-rounds')?.value) || 0;
    const amount     = parseInt(document.getElementById('strat-input-amount')?.value) || 0;
    const triggerVal = parseFloat(document.getElementById('strat-input-trigger')?.value) || 0;
    const mode       = document.querySelector('#strat-mode-toggle .cs-mode-btn.active')?.dataset.mode || 'pct';

    const capital = rounds * amount;
    const cover   = mode === 'krw'
        ? `${(triggerVal * rounds).toLocaleString()}원`
        : `${(triggerVal * rounds).toFixed(1)}%`;

    _setEl('strat-calc-capital', capital > 0 ? `${capital.toLocaleString()}원` : '-');
    _setEl('strat-calc-cover',   cover);

    _setEl('strat-bubble-text', (rounds > 0 && amount > 0 && triggerVal > 0)
        ? `${rounds}차로 나눠 사면 ${cover} 하락까지 매수를 이어가요. 최대 ${capital.toLocaleString()}원이 필요해요.`
        : '주문금액, 간격, 최대 차수를 입력하면 필요한 돈을 계산해 드려요.');
}

// 화면 입력값으로 저장 payload를 만든다 (검증 실패 시 null)
function _buildStratPayload() {
    if (!_stratActiveSym) return null;
    const mode       = document.querySelector('#strat-mode-toggle .cs-mode-btn.active')?.dataset.mode || 'pct';
    const triggerVal = parseFloat(document.getElementById('strat-input-trigger')?.value || 0);
    const sellVal    = parseFloat(document.getElementById('strat-input-trigger-sell')?.value || 0);
    const rounds     = parseInt(document.getElementById('strat-input-rounds')?.value || 0);
    const amount     = parseInt(document.getElementById('strat-input-amount')?.value || 0);
    const symData    = _stratData?.symbols?.find(s => s.symbol === _stratActiveSym);
    const pct        = mode === 'pct' ? triggerVal : (symData?.trigger_pct || 0);
    const krw        = mode === 'krw' ? triggerVal : (symData?.trigger_krw || 0);
    // 매도 간격 — 비워두면 0으로 전송되어 서버에서 매수값(및 %모드는 ATR 동적조정)을 그대로 따른다
    const pctSell    = mode === 'pct' ? sellVal : (symData?.trigger_pct_sell || 0);
    const krwSell    = mode === 'krw' ? sellVal : (symData?.trigger_krw_sell || 0);
    const startPrice = parseFloat(document.getElementById('strat-input-start-price')?.value || 0);
    const autoRebase = !!document.getElementById('strat-input-auto-rebase')?.checked;

    if (rounds <= 0 || amount <= 0) {
        _showAlert('최대 차수와 1회 주문금액을 입력해주세요.', 'warning');
        return null;
    }
    return {
        symData,
        payload: { symbol: _stratActiveSym, trigger_mode: mode,
                   trigger_pct: pct, trigger_krw: krw,
                   trigger_pct_sell: pctSell, trigger_krw_sell: krwSell,
                   max_rounds: rounds, order_amount: amount,
                   start_price: startPrice,
                   auto_rebase_enabled: autoRebase },
    };
}

// 저장하려는 값과 현재 서버값을 비교해 실제 변경된 항목만 뽑는다.
// 변경이 없으면 저장 요청 자체를 보내지 않아 텔레그램에 "X → X" 알림이 가지 않는다.
function _diffStrat(payload, s) {
    if (!s) return [];
    const out  = [];
    const mode = payload.trigger_mode;
    const oldMode = s.trigger_mode || 'pct';
    const modeLabel = m => (m === 'krw' ? '고정금액(원)' : '퍼센트(%)');
    const krwTxt  = v => `${Math.round(v || 0).toLocaleString()}원`;
    const pctTxt  = v => `${(+v || 0)}%`;
    const sellTxt = (v, fmt) => ((+v || 0) > 0 ? fmt(v) : '매수와 동일');

    if (mode !== oldMode) out.push(['트리거 방식', modeLabel(oldMode), modeLabel(mode)]);
    if (mode === 'krw') {
        if (+payload.trigger_krw !== +(s.trigger_krw || 0))
            out.push(['매수 간격', krwTxt(s.trigger_krw), krwTxt(payload.trigger_krw)]);
        if (+payload.trigger_krw_sell !== +(s.trigger_krw_sell || 0))
            out.push(['매도 간격', sellTxt(s.trigger_krw_sell, krwTxt), sellTxt(payload.trigger_krw_sell, krwTxt)]);
    } else {
        if (+payload.trigger_pct !== +(s.trigger_pct || 0))
            out.push(['매수 간격', pctTxt(s.trigger_pct), pctTxt(payload.trigger_pct)]);
        if (+payload.trigger_pct_sell !== +(s.trigger_pct_sell || 0))
            out.push(['매도 간격', sellTxt(s.trigger_pct_sell, pctTxt), sellTxt(payload.trigger_pct_sell, pctTxt)]);
    }
    if (+payload.max_rounds !== +(s.max_rounds || 0))
        out.push(['최대 차수', `${s.max_rounds || 0}차`, `${payload.max_rounds}차`]);
    if (+payload.order_amount !== +(s.order_amount || 0))
        out.push(['1회 주문금액', krwTxt(s.order_amount), krwTxt(payload.order_amount)]);
    if (!!payload.auto_rebase_enabled !== !!s.auto_rebase_enabled)
        out.push(['자동 시작가 트레일링', s.auto_rebase_enabled ? '사용' : '중지',
                  payload.auto_rebase_enabled ? '사용' : '중지']);
    // 시작가는 0(미입력)이면 서버에서 무시하므로 변경으로 치지 않는다
    const newSp = Math.round(payload.start_price || 0);
    const oldSp = Math.round(s.start_price || 0);
    if (newSp > 0 && newSp !== oldSp) out.push(['시작가', krwTxt(oldSp), krwTxt(newSp)]);
    return out;
}

async function _saveStratSettings() {
    const built = _buildStratPayload();
    if (!built) return;
    const { payload, symData } = built;

    const changes = _diffStrat(payload, symData);
    if (changes.length === 0) {
        _showAlert('변경된 항목이 없습니다.', 'info');
        return;
    }
    const roundNote = (symData?.current_round > 0 && changes.some(c => c[0] === '시작가'))
        ? '\n\n※ 현재 차수가 0이 아니라 시작가는 즉시 반영되지 않고, 다음에 0차로 돌아왔을 때 적용됩니다.'
        : '';
    _confirmThen({
        title: `${payload.symbol} 전략 설정 저장`,
        body:  `아래 항목을 변경합니다.\n\n${_changeLines(changes)}${roundNote}`,
        onOk:  () => _doSaveStratSettings(payload),
    });
}

async function _doSaveStratSettings(payload) {
    try {
        const resp = await _apiFetch(API.strategySettings, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
        const data = await resp.json();
        if (data.ok) {
            _stratModeUserSet = false;
            _stratInputsUserSet = false;
            await _fetchStrategy();   // 옛 값이 잠깐 되돌아와 보이는 것 방지
        }
        _showAlert(data.message, data.ok ? 'success' : 'danger');
    } catch { _showAlert('저장 중 오류가 발생했습니다.', 'danger'); }
}

// ── 시작가 재조정 (차수>0 — 중단→저장→초기화→캐치업재시작을 한 번에) ─────────────
// 진행 중인 그리드/원가를 안전하게 이어붙일 방법이 없어(차수-가격 역전 또는
// 원가 왜곡) 리셋 후 재시작이 유일하게 안전한 방법이다. 이 함수는 그 과정을
// 기존 API 호출만으로 순서대로 실행할 뿐, 새 백엔드 로직은 없다.
function _confirmRebaseStartPrice() {
    _resetPending();
    const symbol = _stratActiveSym;
    if (!symbol) return;
    const newPrice = parseFloat(document.getElementById('strat-input-start-price')?.value || 0);
    if (!newPrice || newPrice <= 0) {
        _showAlert('새 시작가를 입력해주세요.', 'warning');
        return;
    }
    _setEl('modalTitle', `${symbol} 시작가 재조정`);
    _setEl('modalBody',
        `${symbol}을(를) 중단하고, 시작가를 ${Math.round(newPrice).toLocaleString()}원으로 저장한 뒤, ` +
        `차수/기준가를 초기화하고 새 시작가 기준으로 다시 시작합니다.\n` +
        `기존 실제 매수 이력은 유지되지만, 진행 중이던 차수/기준가는 초기화됩니다.\n` +
        `계속하시겠습니까?`);
    document.getElementById('confirmBtn').className = 'cs-btn cs-btn-warning';
    _setReauthVisible(false);
    _pendingRebaseFn = () => _doRebaseStartPrice(symbol, newPrice);
    _showModal(_modal, document.getElementById('confirmModal'));
}

async function _doRebaseStartPrice(symbol, newPrice) {
    try {
        const symData = _stratData?.symbols?.find(s => s.symbol === symbol);
        if (symData?.running) {
            const stopResp = await _apiFetch(API.stop, {
                method: 'POST',
                body: JSON.stringify({ symbol }),
            });
            const stopData = await stopResp.json();
            if (!stopData.ok) {
                _showAlert(stopData.message || `${symbol} 중지 실패`, 'danger');
                return;
            }
        }

        const saveResp = await _apiFetch(API.strategySettings, {
            method: 'POST',
            body: JSON.stringify({ symbol, start_price: newPrice }),
        });
        const saveData = await saveResp.json();
        if (!saveData.ok) {
            _showAlert(saveData.message || `${symbol} 시작가 저장 실패`, 'danger');
            return;
        }

        // 이후는 기존 "신규 시작" 흐름 그대로 재사용 — 갭 모달에서 실제/가상
        // 캐치업 선택 후 확인하면 /api/bot/start(fresh:true)가 호출된다.
        await _openGapCheck(symbol, true);
        await _fetchStrategy();
    } catch {
        _showAlert('시작가 재조정 처리 중 오류가 발생했습니다.', 'danger');
    }
}

// ── 차수별 예상가 테이블 ──────────────────────────────────────────────────────

function _togglePriceTable() {
    _stratTableOpen = !_stratTableOpen;
    if (_stratTableOpen) _plannerScrolledSym = null;   // 다시 열면 현재 차수 줄로
    const wrap = document.getElementById('strat-price-table-wrap');
    const btn  = document.getElementById('strat-table-btn');
    if (wrap) wrap.style.display = _stratTableOpen ? '' : 'none';
    if (btn)  btn.textContent = _stratTableOpen ? '그리드 플래너 숨기기 ▲' : '그리드 플래너 ▼';
    if (_stratTableOpen) _calcAndRenderPriceTable();
}

let _plannerTimer = null;
let _plannerScrolledSym = null;   // 현재 차수 줄로 자동 스크롤을 마친 종목
// 그리드 플래너 재계산 조건 — 전략 탭은 3초마다 다시 그리는데, 입력값·현재 차수가
// 그대로면 표를 다시 받지 않는다(예전엔 매번 "계산 중…"으로 비웠다가 그려서 깜빡였다).
let _plannerKey  = null;   // 마지막으로 그린 표의 계산 조건
let _plannerSym  = null;   // 마지막으로 그린 표의 종목
let _plannerAt   = 0;      // 마지막으로 그린 시각(ms)
let _plannerBusy = false;  // 요청 진행 중
const PLANNER_LIVE_REFRESH_MS = 30000;  // 시작가가 비어 현재가 기준으로 계산할 때만 주기 갱신
function _calcPlannerDebounced() {
    clearTimeout(_plannerTimer);
    _plannerTimer = setTimeout(_calcAndRenderPriceTable, 350);
}

function _fmtQty(q) {
    const n = Number(q) || 0;
    return n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

async function _calcAndRenderPriceTable() {
    const tbody = document.getElementById('strat-price-tbody');
    if (!tbody || !_stratActiveSym) return;

    const mode       = document.querySelector('#strat-mode-toggle .cs-mode-btn.active')?.dataset.mode || 'pct';
    const rounds     = parseInt(document.getElementById('strat-input-rounds')?.value) || 50;
    const triggerVal = parseFloat(document.getElementById('strat-input-trigger')?.value) || 0;
    const sellVal    = parseFloat(document.getElementById('strat-input-trigger-sell')?.value) || 0;
    const amount     = parseInt(document.getElementById('strat-input-amount')?.value) || 0;
    const startPrice = parseFloat(document.getElementById('strat-input-start-price')?.value) || 0;

    _setEl('strat-ref-label', startPrice > 0 ? `${Math.round(startPrice).toLocaleString()}원` : '현재가');

    const params = new URLSearchParams({
        symbol:       _stratActiveSym,
        trigger_mode: mode,
        order_amount: amount,
        max_rounds:   rounds,
        start_price:  startPrice,
    });
    params.set(mode === 'krw' ? 'trigger_krw' : 'trigger_pct', triggerVal);
    params.set(mode === 'krw' ? 'trigger_krw_sell' : 'trigger_pct_sell', sellVal);

    const curRound = (_stratData?.symbols || []).find(x => x.symbol === _stratActiveSym)?.current_round || 0;
    const key = `${params.toString()}|${curRound}`;
    const liveStale = startPrice <= 0 && Date.now() - _plannerAt > PLANNER_LIVE_REFRESH_MS;
    if (key === _plannerKey && !liveStale) return;   // 같은 조건이면 그대로 둔다
    if (_plannerBusy) return;                          // 진행 중이면 다음 갱신 때 다시 확인
    _plannerBusy = true;

    // "계산 중…"은 처음 열 때와 종목을 바꿨을 때만 — 그 외에는 기존 표를 둔 채 바꿔 끼운다
    if (_plannerSym !== _stratActiveSym || !tbody.querySelector('tr')) {
        tbody.innerHTML = '<tr><td colspan="6" class="cs-trade-empty">계산 중…</td></tr>';
    }
    try {
        const data = await _fetchJson(`${API.planner}?${params.toString()}`);
        const rows = (data && data.rows) || [];
        const sum  = (data && data.summary) || {};

        // 요약: 자본 소진가 / 1회전 예상손익
        _setEl('strat-calc-exhaust', sum.exhaust_price > 0
            ? `${Math.round(sum.exhaust_price).toLocaleString()}원 (${sum.exhaust_drop_pct}%)` : '-');
        const netEl = document.getElementById('strat-calc-totalnet');
        if (netEl) {
            const t = sum.total_net || 0;
            netEl.textContent = rows.length ? `${_sign(t)}${Math.round(t).toLocaleString()}원` : '-';
            netEl.className = `cs-strat-calc-val ${_colorClass(t)}`;
        }

        if (!rows.length) {
            _plannerKey = key;
            _plannerSym = _stratActiveSym;
            _plannerAt  = Date.now();
            tbody.innerHTML = '<tr><td colspan="6" class="cs-trade-empty">시작가·주문금액·차수·트리거를 입력하세요</td></tr>';
            return;
        }
        _plannerKey = key;
        _plannerSym = _stratActiveSym;
        _plannerAt  = Date.now();
        tbody.innerHTML = rows.map(r => {
            const netColor = r.net >= 0 ? 'var(--cs-profit)' : 'var(--cs-loss)';
            const netSign  = r.net >= 0 ? '+' : '';
            return `<tr${r.round === curRound ? ' class="is-current" title="현재 차수"' : ''}>
                <td>${r.round}차</td>
                <td class="cs-buy">${Math.round(r.buy_price).toLocaleString()}원</td>
                <td>${_fmtQty(r.quantity)}</td>
                <td class="cs-sell">${Math.round(r.sell_price).toLocaleString()}원</td>
                <td style="color:var(--cs-muted)">${r.drop_pct}%</td>
                <td style="color:${netColor}">${netSign}${Math.round(r.net).toLocaleString()}</td>
            </tr>`;
        }).join('');
        // 현재 차수 줄로 한 번만 스크롤 (표를 처음 열거나 종목을 바꿨을 때) —
        // 3초마다 다시 그려도 사용자가 보던 위치를 빼앗지 않는다
        const curRow = tbody.querySelector('tr.is-current');
        const scrollBox = tbody.closest('.cs-price-table-scroll');
        if (curRow && scrollBox && _plannerScrolledSym !== _stratActiveSym) {
            scrollBox.scrollTop = Math.max(0, curRow.offsetTop - scrollBox.clientHeight / 3);
            _plannerScrolledSym = _stratActiveSym;
        }
    } catch (err) {
        console.error('[CryptoSplit] planner error:', err);
        // 이미 그려 둔 같은 종목의 표가 있으면 그대로 두고, 다음 갱신 때 다시 시도한다
        if (_plannerSym !== _stratActiveSym || !tbody.querySelector('tr:not(:has(.cs-trade-empty))')) {
            tbody.innerHTML = '<tr><td colspan="6" class="cs-trade-empty">계산 실패</td></tr>';
        }
    } finally {
        _plannerBusy = false;
    }
}

// ── 전략 모니터링 카드 ────────────────────────────────────────────────────────

function _renderStratMonitor(symbols) {
    const list = document.getElementById('market-price-list');
    if (!list) return;
    if (!list.dataset.built) {
        list.innerHTML = '';
        list.dataset.built = 'true';
    }
    symbols.forEach(s => {
        if (!document.getElementById(`strat-card-${s.symbol}`))
            list.appendChild(_makeStratMonitorCard(s.symbol));
        _updateStratMonitorCard(s);
    });
}

const MASCOT_SRC = '/static/images/icon-192.png';

// 가격 차이 표시 — 원 단위(소수점 2자리까지)
function _fmtGap(d) {
    return `${Number(Math.abs(d).toFixed(2)).toLocaleString()}원`;
}

function _makeStratMonitorCard(sym) {
    const meta = COIN_META[sym] || { name: sym, letter: sym.slice(0, 4), css: '' };
    const card = document.createElement('div');
    card.id = `strat-card-${sym}`;
    card.className = 'cs-strat-card';
    card.innerHTML = `
        <div class="cs-cb-banner" id="strat-card-${sym}-cb" style="display:none"></div>
        <div class="cs-strat-card-header">
            <div class="cs-coin-ring" id="strat-card-${sym}-ring">${_coinIconHtml(sym, meta)}</div>
            <div class="cs-strat-card-titles">
                <span class="cs-strat-card-title">${meta.name}</span>
                <span class="cs-strat-card-sub" id="strat-card-${sym}-rounds">-</span>
            </div>
            <span class="cs-badge cs-badge-stopped" id="strat-card-${sym}-badge">
                <span id="strat-card-${sym}-badge-label">-</span>
            </span>
        </div>
        <div class="cs-strat-price-line">
            <span class="cs-strat-price-big" id="strat-card-${sym}-price">-</span>
            <span class="cs-strat-pnl-col">
                <span class="cs-strat-pnl-val cs-neutral" id="strat-card-${sym}-pnl">-</span>
                <span class="cs-strat-card-point" id="strat-card-${sym}-point"></span>
            </span>
        </div>
        <div class="cs-state-slot">
            <div class="cs-trig-grid" id="strat-card-${sym}-trig-grid">
                <div class="cs-trig cs-trig-buy">
                    <span class="cs-trig-title" id="strat-card-${sym}-buy-title">매수 트리거</span>
                    <span class="cs-trig-price" id="strat-card-${sym}-buy-trig">-</span>
                    <div class="cs-trig-bar"><div class="cs-trig-fill" id="strat-card-${sym}-buy-near"></div></div>
                    <span class="cs-trig-order" id="strat-card-${sym}-buy-order">대기 주문 없음</span>
                </div>
                <div class="cs-trig cs-trig-sell">
                    <span class="cs-trig-title" id="strat-card-${sym}-sell-title">매도 트리거</span>
                    <span class="cs-trig-price" id="strat-card-${sym}-sell-trig">-</span>
                    <div class="cs-trig-bar"><div class="cs-trig-fill" id="strat-card-${sym}-sell-near"></div></div>
                    <span class="cs-trig-order" id="strat-card-${sym}-sell-order">대기 주문 없음</span>
                </div>
            </div>
            <div class="cs-waiting" id="strat-card-${sym}-waiting" style="display:none">
                <img class="cs-waiting-mascot" src="${MASCOT_SRC}" alt="" width="56" height="56">
                <p class="cs-waiting-text" id="strat-card-${sym}-waiting-text"></p>
            </div>
        </div>
        <div class="cs-strat-meta">
            <div><span class="cs-strat-meta-label">시작가</span><b id="strat-card-${sym}-start">-</b></div>
            <div><span class="cs-strat-meta-label">기준가</span><b id="strat-card-${sym}-ref">-</b></div>
            <div><span class="cs-strat-meta-label">오늘 체결</span><b id="strat-card-${sym}-trades">-</b></div>
        </div>
        <div class="cs-strat-card-spacer"></div>
        <div class="cs-bulk-toggle-row">
            <label for="bulk-${sym}">전체 가동/중지 대상</label>
            <label class="cs-switch" title="전체 가동/전체 중지 버튼을 눌렀을 때 이 종목도 함께 적용할지 설정합니다">
                <input type="checkbox" id="bulk-${sym}" data-symbol="${sym}">
                <span class="cs-switch-slider"></span>
            </label>
        </div>
        <div class="cs-strat-card-actions">
            <button class="cs-btn cs-btn-primary cs-btn-start-main"     data-action="start_fresh"  data-symbol="${sym}" id="strat-card-${sym}-start-btn"  style="display:none">신규 시작</button>
            <button class="cs-btn cs-btn-secondary cs-btn-start-resume" data-action="start_resume" data-symbol="${sym}" id="strat-card-${sym}-resume-btn" style="display:none">이어서 시작</button>
            <button class="cs-btn cs-btn-warning"                       data-action="reset"        data-symbol="${sym}" id="strat-card-${sym}-reset-btn"  style="display:none">초기화</button>
            <button class="cs-btn cs-btn-danger"                        data-action="stop"         data-symbol="${sym}" id="strat-card-${sym}-stop-btn"   style="display:none">자동매매 중지</button>
        </div>`;
    card.querySelector(`#bulk-${sym}`)?.addEventListener('change', e =>
        _toggleBulkEnabled(sym, e.target.checked));
    return card;
}

function _updateStratMonitorCard(s) {
    const sym = s.symbol;
    const won = v => (v > 0 ? `${v.toLocaleString()}원` : '-');

    const cb = document.getElementById(`strat-card-${sym}-cb`);
    if (cb) {
        if (s.circuit_breaker) {
            const m = Math.floor(s.cb_seconds_left / 60), sec = s.cb_seconds_left % 60;
            const t = m > 0 ? `${m}분 ${sec}초` : `${sec}초`;
            cb.style.display = '';
            cb.textContent = `서킷브레이커 작동 중, ${t} 뒤 매수를 다시 시작해요`;
        } else {
            cb.style.display = 'none';
        }
    }

    const badge = document.getElementById(`strat-card-${sym}-badge`);
    if (badge) badge.className = `cs-badge ${s.running ? 'cs-badge-running' : 'cs-badge-stopped'}`;
    _setEl(`strat-card-${sym}-badge-label`, s.running ? '가동중' : '중지');

    // 차수 링 — 현재 차수/최대 차수만큼 금색으로 채운다
    const ring = document.getElementById(`strat-card-${sym}-ring`);
    if (ring) {
        const pct = s.max_rounds > 0 ? Math.min(100, s.current_round / s.max_rounds * 100) : 0;
        ring.style.background =
            `conic-gradient(var(--cs-gold) 0 ${pct}%, var(--cs-ring-base) ${pct}% 100%)`;
    }
    _setEl(`strat-card-${sym}-rounds`, `${s.current_round}차 / ${s.max_rounds}차`);

    _setEl(`strat-card-${sym}-price`, won(s.current_price));
    _setEl(`strat-card-${sym}-ref`,   won(s.reference_price));
    _setEl(`strat-card-${sym}-start`, won(s.start_price));

    const bulkTg = document.getElementById(`bulk-${sym}`);
    if (bulkTg && document.activeElement !== bulkTg) {
        bulkTg.checked = s.bulk_enabled !== false;  // 기본 ON
    }

    // 0차 대기 — 현재가가 시작가보다 높아 첫 매수를 기다리는 중이면 트리거 대신
    // 마스코트가 첫 매수 조건을 알려준다.
    const cur = s.current_price, buy = s.buy_trigger_price, sell = s.sell_trigger_price;
    const waiting = s.current_round === 0 && s.start_price > 0 && cur > s.start_price;
    const waitEl  = document.getElementById(`strat-card-${sym}-waiting`);
    const trigEl  = document.getElementById(`strat-card-${sym}-trig-grid`);
    if (waitEl) waitEl.style.display = waiting ? '' : 'none';
    if (trigEl) trigEl.style.display = waiting ? 'none' : '';
    if (waiting) {
        const gap = _fmtGap(cur - s.start_price);
        const start = `${s.start_price.toLocaleString()}원`;
        _setEl(`strat-card-${sym}-waiting-text`, s.running
            ? `현재가가 시작가보다 ${gap} 높아요. ${start}에 닿으면 첫 매수를 해요.`
            : `현재가가 시작가보다 ${gap} 높아요. 자동매매를 켜 두면 ${start}에서 첫 매수를 해요.`);
    }

    // 매수/매도 트리거 타일 — 막대는 매수가~매도가 구간에서 각 트리거에 얼마나
    // 가까워졌는지(가까울수록 길게)를 보여준다.
    const valid = buy > 0 && sell > buy && cur > 0;
    const clamp = v => Math.max(0, Math.min(100, v));
    _setEl(`strat-card-${sym}-buy-title`,  valid ? `매수까지 ${_fmtGap(Math.max(0, cur - buy))}`  : '매수 트리거');
    _setEl(`strat-card-${sym}-sell-title`, valid ? `매도까지 ${_fmtGap(Math.max(0, sell - cur))}` : '매도 트리거');
    _setEl(`strat-card-${sym}-buy-trig`,  won(buy));
    _setEl(`strat-card-${sym}-sell-trig`, won(sell));
    const buyNear  = document.getElementById(`strat-card-${sym}-buy-near`);
    const sellNear = document.getElementById(`strat-card-${sym}-sell-near`);
    if (buyNear)  buyNear.style.width  = valid ? `${clamp(100 - (cur - buy) / (sell - buy) * 100)}%` : '0%';
    if (sellNear) sellNear.style.width = valid ? `${clamp(100 - (sell - cur) / (sell - buy) * 100)}%` : '0%';

    // 미체결 주문 — 카드 높이가 주문 유무로 바뀌지 않도록 매수/매도 타일 안의
    // 고정 줄에 표시한다 (같은 쪽 주문이 여러 건이면 건수와 가장 오래된 경과 시간).
    ['buy', 'sell'].forEach(side => {
        const el = document.getElementById(`strat-card-${sym}-${side}-order`);
        if (!el) return;
        const list = (s.open_orders || []).filter(o => o.side === side);
        if (list.length === 0) {
            el.textContent = '대기 주문 없음';
            el.classList.remove('is-active');
            return;
        }
        const elapsed = Math.max(...list.map(o => o.elapsed_sec || 0));
        const m = Math.floor(elapsed / 60), sec = elapsed % 60;
        const t = m > 0 ? `${m}분 ${sec}초` : `${sec}초`;
        const label = side === 'buy' ? '매수' : '매도';
        el.textContent = list.length > 1
            ? `${label} ${list.length}건 대기 ${t}`
            : `${label} 대기 ${t}`;
        el.classList.add('is-active');
    });

    const pnlEl = document.getElementById(`strat-card-${sym}-pnl`);
    if (pnlEl) {
        const p = s.today_net_pnl ?? 0;
        pnlEl.textContent = `오늘 ${_sign(p)}${Math.round(p).toLocaleString()}원`;
        pnlEl.className = `cs-strat-pnl-val ${_colorClass(p)}`;
    }
    const pointEl = document.getElementById(`strat-card-${sym}-point`);
    if (pointEl) {
        const pt = s.today_point ?? 0;
        pointEl.textContent = pt > 0 ? `포인트 +${Math.round(pt).toLocaleString()}원` : '';
    }
    _setEl(`strat-card-${sym}-trades`, `${s.today_trades ?? 0}회`);

    const startBtn  = document.getElementById(`strat-card-${sym}-start-btn`);
    const resumeBtn = document.getElementById(`strat-card-${sym}-resume-btn`);
    const resetBtn  = document.getElementById(`strat-card-${sym}-reset-btn`);
    const stopBtn   = document.getElementById(`strat-card-${sym}-stop-btn`);
    if (startBtn)  startBtn.style.display  = s.running ? 'none' : '';
    if (resumeBtn) resumeBtn.style.display = s.running ? 'none' : '';
    if (resetBtn)  resetBtn.style.display  = s.running ? 'none' : '';
    if (stopBtn)   stopBtn.style.display   = s.running ? '' : 'none';
}

// ── 투자내역 페이지 ───────────────────────────────────────────────────────────

function _initTradesPage() {
    // 퀵 날짜 버튼 초기화 (today 기본값, fetch 없이)
    _applyQuickRange('day', false);

    const sel = document.getElementById('trades-sym-select');
    if (sel) {
        BOT_SYMBOLS.forEach(sym => {
            const opt = document.createElement('option');
            opt.value = sym; opt.textContent = sym;
            sel.appendChild(opt);
        });
    }

    // 퀵 날짜 버튼 클릭 — 이미 활성 상태인 버튼을 다시 누르면 해제(날짜 직접 입력 가능)
    document.querySelectorAll('.cs-trades-quick-row .cs-chip').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.classList.contains('active') && _tradesQuickRange === btn.dataset.range) {
                _clearTradesQuickRange();
            } else {
                _applyQuickRange(btn.dataset.range);
            }
        });
    });

    // 보조 선택기 — 현재 모드(일/주/월)에 맞는 특정 날짜로 이동 (브라우저의 x 버튼으로 지우면 잠금 해제)
    document.getElementById('trades-jump-picker')?.addEventListener('change', (e) => {
        if (e.target.value) _applyJumpPicker(e.target.value);
        else                _clearTradesQuickRange();
    });

    // 날짜 직접 변경 시 퀵 버튼 활성화 해제 (잠금 해제 상태에서만 change 이벤트가 발생함)
    ['trades-start', 'trades-end'].forEach(id => {
        document.getElementById(id)?.addEventListener('change', () => {
            _tradesQuickRange = null;
            document.querySelectorAll('.cs-trades-quick-row .cs-chip').forEach(b => b.classList.remove('active'));
        });
    });

    document.querySelectorAll('#trades-sub-tabs .cs-home-tab').forEach(btn => {
        btn.addEventListener('click', () => _switchTradesTab(btn.dataset.tradesTab));
    });

    document.getElementById('trades-search-btn')?.addEventListener('click', () => {
        _tradesStart = document.getElementById('trades-start')?.value || '';
        _tradesEnd   = document.getElementById('trades-end')?.value   || '';
        _tradesSym   = document.getElementById('trades-sym-select')?.value || 'all';
        _selectedOrderIds.clear();
        _updateDeleteCount();
        _fetchTradesActive();
    });

    _renderPresetChips();
    document.getElementById('trades-preset-row')?.addEventListener('click', e => {
        const delBtn = e.target.closest('.cs-preset-chip-del');
        if (delBtn) { _deletePreset(parseInt(delBtn.dataset.idx)); return; }
        const chip = e.target.closest('.cs-preset-chip');
        if (chip) { _applyPreset(parseInt(chip.dataset.idx)); return; }
        if (e.target.closest('#trades-preset-save-btn')) _saveCurrentPreset();
    });

    document.getElementById('trades-delete-mode-btn')?.addEventListener('click', _toggleDeleteMode);
    document.getElementById('trades-export-btn')?.addEventListener('click', _exportTradesCsv);
    document.getElementById('trades-select-all-btn')?.addEventListener('click', _selectAllOrders);
    document.getElementById('trades-delete-selected-btn')?.addEventListener('click', _confirmDeleteSelected);
    document.getElementById('trades-delete-range-btn')?.addEventListener('click', _confirmDeleteRange);

    // 페이지 이동 버튼 (이벤트 위임)
    document.addEventListener('click', e => {
        const btn = e.target.closest('.cs-page-btn');
        if (!btn) return;
        const step = btn.dataset.dir === 'next' ? 1 : -1;
        if (btn.dataset.pager === 'fills') { _fillsPage += step; _renderTradeFills(); }
        else                               { _pnlPage   += step; _renderTradePnl();   }
    });

    // 체크박스 변경 / 페이지 직접 입력 (이벤트 위임)
    document.addEventListener('change', e => {
        const cb = e.target.closest('.cs-trade-check');
        if (cb) {
            if (!_tradesDeleteMode) return;
            const id = parseInt(cb.dataset.orderId);
            if (cb.checked) _selectedOrderIds.add(id);
            else _selectedOrderIds.delete(id);
            cb.closest('tr')?.classList.toggle('cs-trade-row-selected', cb.checked);
            _updateDeleteCount();
            return;
        }
        const pageInp = e.target.closest('.cs-page-input');
        if (pageInp) {
            const maxPage = parseInt(pageInp.max) || 1;
            const page    = Math.min(Math.max(parseInt(pageInp.value) || 1, 1), maxPage);
            if (pageInp.dataset.pager === 'fills') { _fillsPage = page; _renderTradeFills(); }
            else                                   { _pnlPage   = page; _renderTradePnl();   }
        }
    });
}

// 체결/실현손익 조회 — 조회 중 표시와 실패 안내를 목록 자리에 띄운다. 예전엔 실패해도
// 콘솔에만 남아서, 전체기간처럼 오래 걸리다 끊긴 조회가 "아무 반응 없음"으로 보였다.
// 일→전체처럼 연달아 누르면 늦게 도착한 이전 응답이 최신 결과를 덮지 않도록 순번으로 거른다.
let _tradesFetchSeq = 0;

async function _fetchTradesActive() {
    const seq  = ++_tradesFetchSeq;
    const list = document.getElementById(
        _tradesActiveSubTab === 'fills' ? 'trades-fills-list' : 'trades-pnl-list');
    if (list) list.innerHTML = '<p class="cs-trade-empty">불러오는 중…</p>';
    try {
        if (_tradesActiveSubTab === 'fills') await _fetchTradeFills(seq);
        else                                  await _fetchTradePnl(seq);
    } catch (err) {
        console.error('[CryptoSplit] trades fetch error:', err);
        if (list && seq === _tradesFetchSeq) {
            list.innerHTML = `<p class="cs-trade-empty">조회에 실패했습니다 — ${_escapeHtml(err.message || String(err))}<br>잠시 후 다시 조회해주세요</p>`;
        }
    }
}

function _fmtDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// 일/주/월/전체 버튼이 활성화된 동안은 날짜를 직접 입력할 수 없게 잠근다 —
// 자동 계산된 기간과 수동 편집이 뒤섞이는 걸 방지. 특정 날짜/주/달로 옮기고
// 싶으면 옆의 보조 선택기(_syncJumpPicker)를 쓴다 — 모드(버튼)는 그대로 유지된다.
function _setTradesDateLock(locked) {
    const startEl = document.getElementById('trades-start');
    const endEl   = document.getElementById('trades-end');
    if (startEl) startEl.disabled = locked;
    if (endEl)   endEl.disabled   = locked;
    const notice = document.getElementById('trades-lock-notice');
    if (notice) notice.style.display = locked ? '' : 'none';
}

// 현재 활성 모드(range)에 맞춰 보조 선택기의 종류(날짜/월)와 안내문구를 맞춘다.
// day/week는 특정 하루를 고르면 되므로 type=date, month는 type=month.
// all은 고를 게 없으므로 숨긴다.
function _syncJumpPicker(range) {
    const picker = document.getElementById('trades-jump-picker');
    if (!picker) return;
    if (range === 'all') {
        picker.style.display = 'none';
        return;
    }
    picker.style.display = '';
    picker.type  = (range === 'month') ? 'month' : 'date';
    picker.title = range === 'day'   ? '조회할 날짜 선택'
                 : range === 'week'  ? '해당 주의 아무 날짜나 선택 (월~일)'
                 : '조회할 월 선택';
    picker.value = '';
}

function _applyQuickRange(range, doFetch = true) {
    const today = new Date();
    const todayStr = _fmtDate(today);
    let start;

    switch (range) {
        case 'day':
            start = todayStr;
            break;
        case 'week': {
            const d = new Date(today);
            d.setDate(d.getDate() - 6);
            start = _fmtDate(d);
            break;
        }
        case 'month':
            start = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-01`;
            break;
        case 'all':
        default:
            start = PROJECT_START_DATE;
    }

    const startEl = document.getElementById('trades-start');
    const endEl   = document.getElementById('trades-end');
    if (startEl) startEl.value = start;
    if (endEl)   endEl.value   = todayStr;
    _tradesStart    = start;
    _tradesEnd      = todayStr;
    _tradesQuickRange = range;
    _tradesJumpUsed   = false;

    document.querySelectorAll('.cs-trades-quick-row .cs-chip').forEach(b =>
        b.classList.toggle('active', b.dataset.range === range));
    _syncJumpPicker(range);
    _setTradesDateLock(true);

    if (doFetch) _fetchTradesActive();
}

// 일/주/월/전체 버튼을 다시 눌러 해제 → 날짜를 자유롭게 직접 입력할 수 있게 한다.
function _clearTradesQuickRange() {
    _tradesQuickRange = null;
    _tradesJumpUsed   = false;
    document.querySelectorAll('.cs-trades-quick-row .cs-chip').forEach(b => b.classList.remove('active'));
    const picker = document.getElementById('trades-jump-picker');
    if (picker) picker.style.display = 'none';
    _setTradesDateLock(false);
}

// 보조 선택기로 특정 날짜/주/달을 고르면 — 모드(일/주/월 버튼)는 그대로 둔 채
// 그 날짜를 기준으로 한 기간만 반영한다 (예: "일" 모드에서 지난 특정 하루 조회).
function _applyJumpPicker(value) {
    if (!value || !_tradesQuickRange) return;
    let start, end;

    if (_tradesQuickRange === 'month') {
        const [y, m] = value.split('-').map(Number);
        start = `${value}-01`;
        end   = _fmtDate(new Date(y, m, 0));  // 해당 월의 마지막 날
    } else if (_tradesQuickRange === 'week') {
        const d   = new Date(`${value}T00:00:00`);
        const dow = d.getDay();  // 0=일 ... 6=토
        const mon = new Date(d);
        mon.setDate(d.getDate() + (dow === 0 ? -6 : 1 - dow));
        const sun = new Date(mon);
        sun.setDate(mon.getDate() + 6);
        start = _fmtDate(mon);
        end   = _fmtDate(sun);
    } else {  // 'day'
        start = value;
        end   = value;
    }

    const startEl = document.getElementById('trades-start');
    const endEl   = document.getElementById('trades-end');
    if (startEl) startEl.value = start;
    if (endEl)   endEl.value   = end;
    _tradesStart    = start;
    _tradesEnd      = end;
    _tradesJumpUsed = true;

    _fetchTradesActive();
}

// ── 손익 필터 프리셋 (localStorage 저장) ─────────────────────────────────────

function _loadPresets() {
    try {
        const raw = localStorage.getItem(TRADES_PRESET_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch { return []; }
}

function _savePresets(presets) {
    try { localStorage.setItem(TRADES_PRESET_KEY, JSON.stringify(presets.slice(0, 20))); } catch {}
}

function _renderPresetChips() {
    const row = document.getElementById('trades-preset-row');
    if (!row) return;
    const presets = _loadPresets();
    const chipsHtml = presets.map((p, i) => `
        <span class="cs-preset-chip" data-idx="${i}">
            <span class="cs-preset-chip-name">${_escapeHtml(p.name)}</span>
            <span class="cs-preset-chip-del" data-idx="${i}" title="삭제">×</span>
        </span>`).join('');
    row.innerHTML = `${chipsHtml}<button class="cs-preset-add-btn" id="trades-preset-save-btn">+ 프리셋 저장</button>`;
}

function _saveCurrentPreset() {
    const name = prompt('프리셋 이름을 입력하세요 (예: 이번달 ETH)');
    if (!name || !name.trim()) return;
    const start = document.getElementById('trades-start')?.value || '';
    const end   = document.getElementById('trades-end')?.value   || '';
    const sym   = document.getElementById('trades-sym-select')?.value || 'all';
    const presets = _loadPresets();
    // 보조 선택기로 기본(오늘 기준) 외 특정 날짜를 골랐다면, 재현 시점 기준으로
    // 다시 계산되는 range 대신 그때 계산된 고정 start/end를 그대로 저장한다.
    const range = _tradesJumpUsed ? null : _tradesQuickRange;
    presets.push({ name: name.trim().slice(0, 20), range, start, end, sym });
    _savePresets(presets);
    _renderPresetChips();
    _showAlert('프리셋이 저장되었습니다.', 'success');
}

function _applyPreset(idx) {
    const p = _loadPresets()[idx];
    if (!p) return;

    if (p.range) {
        _applyQuickRange(p.range, false);
    } else {
        const startEl = document.getElementById('trades-start');
        const endEl   = document.getElementById('trades-end');
        if (startEl) startEl.value = p.start;
        if (endEl)   endEl.value   = p.end;
        _tradesStart      = p.start;
        _tradesEnd        = p.end;
        _tradesQuickRange = null;
        _tradesJumpUsed   = false;
        document.querySelectorAll('.cs-trades-quick-row .cs-chip').forEach(b => b.classList.remove('active'));
        _setTradesDateLock(false);
    }

    const symSel = document.getElementById('trades-sym-select');
    if (symSel) symSel.value = p.sym || 'all';
    _tradesSym = p.sym || 'all';

    _selectedOrderIds.clear();
    _updateDeleteCount();
    _fetchTradesActive();
}

function _deletePreset(idx) {
    const presets = _loadPresets();
    presets.splice(idx, 1);
    _savePresets(presets);
    _renderPresetChips();
}

function _toggleDeleteMode() {
    _tradesDeleteMode = !_tradesDeleteMode;
    _selectedOrderIds.clear();

    const btn = document.getElementById('trades-delete-mode-btn');
    const bar = document.getElementById('trades-delete-bar');
    if (btn) {
        btn.textContent = _tradesDeleteMode ? '삭제모드 종료' : '삭제모드';
        btn.className   = _tradesDeleteMode
            ? 'cs-btn cs-btn-danger cs-btn-sm'
            : 'cs-btn cs-btn-secondary cs-btn-sm';
    }
    if (bar) bar.style.display = _tradesDeleteMode ? 'flex' : 'none';

    const selAllBtn = document.getElementById('trades-select-all-btn');
    if (selAllBtn) selAllBtn.textContent = '전체 선택';

    _updateDeleteCount();
    _fetchTradesActive();
}

function _updateDeleteCount() {
    const n = _selectedOrderIds.size;
    const countEl  = document.getElementById('trades-delete-count');
    const delBtn   = document.getElementById('trades-delete-selected-btn');
    if (countEl) countEl.textContent = `${n}건 선택`;
    if (delBtn) delBtn.disabled = n === 0;
}

function _selectAllOrders() {
    const allCbs = document.querySelectorAll('.cs-trade-check');
    const anyUnchecked = [...allCbs].some(cb => !cb.checked);
    allCbs.forEach(cb => {
        cb.checked = anyUnchecked;
        const id = parseInt(cb.dataset.orderId);
        if (anyUnchecked) _selectedOrderIds.add(id);
        else _selectedOrderIds.delete(id);
        cb.closest('tr')?.classList.toggle('cs-trade-row-selected', anyUnchecked);
    });
    const btn = document.getElementById('trades-select-all-btn');
    if (btn) btn.textContent = anyUnchecked ? '전체 해제' : '전체 선택';
    _updateDeleteCount();
}

function _confirmDeleteSelected() {
    if (_selectedOrderIds.size === 0) return;
    const n = _selectedOrderIds.size;
    _setEl('modalTitle', '선택 내역 삭제');
    _setEl('modalBody',  `선택한 ${n}건의 내역을 삭제하시겠습니까?\n이 작업은 되돌릴 수 없으며 손익 통계에 영향을 줄 수 있습니다.`);
    document.getElementById('confirmBtn').className = 'cs-btn cs-btn-danger';
    _setReauthVisible(false);
    _resetPending();
    _pendingDeleteFn = _doDeleteSelected;
    _showModal(_modal, document.getElementById('confirmModal'));
}

function _confirmDeleteRange() {
    const start = _tradesStart || document.getElementById('trades-start')?.value || '';
    const end   = _tradesEnd   || document.getElementById('trades-end')?.value   || '';
    const sym   = _tradesSym || 'all';
    const symLabel = sym === 'all' ? '전체 심볼' : sym;
    _setEl('modalTitle', '기간 전체 삭제');
    _setEl('modalBody',  `${start} ~ ${end} 기간의 ${symLabel} 내역을 모두 삭제하시겠습니까?\n이 작업은 되돌릴 수 없으며 손익 통계에 영향을 줄 수 있습니다.`);
    document.getElementById('confirmBtn').className = 'cs-btn cs-btn-danger';
    _setReauthVisible(true);
    _resetPending();
    _pendingDeleteFn = _doDeleteRange;
    _showModal(_modal, document.getElementById('confirmModal'));
}

async function _doDeleteSelected() {
    const ids = [..._selectedOrderIds];
    try {
        const resp = await _apiFetch(API.deleteOrders, {
            method:  'DELETE',
            body:    JSON.stringify({ ids }),
        });
        const data = await resp.json();
        _showAlert(data.message, data.ok ? 'success' : 'danger');
        if (data.ok) {
            _selectedOrderIds.clear();
            _updateDeleteCount();
            document.getElementById('trades-select-all-btn').textContent = '전체 선택';
            await _fetchTradesActive();
        }
    } catch { _showAlert('삭제 중 오류가 발생했습니다.', 'danger'); }
}

async function _doDeleteRange() {
    const start = _tradesStart || document.getElementById('trades-start')?.value || '';
    const end   = _tradesEnd   || document.getElementById('trades-end')?.value   || '';
    const sym   = _tradesSym || 'all';
    const reauth = _reauthPassword();
    try {
        const resp = await _apiFetch(API.deleteOrders, {
            method:  'DELETE',
            body:    JSON.stringify({ start, end, symbol: sym, _reauth_password: reauth }),
        });
        const data = await resp.json();
        _showAlert(data.message, data.ok ? 'success' : 'danger');
        if (data.ok) {
            _selectedOrderIds.clear();
            _updateDeleteCount();
            document.getElementById('trades-select-all-btn').textContent = '전체 선택';
            await _fetchTradesActive();
        }
    } catch { _showAlert('삭제 중 오류가 발생했습니다.', 'danger'); }
}

async function _fetchTradeFills(seq) {
    const params = new URLSearchParams({ start: _tradesStart, end: _tradesEnd, symbol: _tradesSym });
    const data   = await _fetchJson(`${API.tradeFills}?${params}`, null, FETCH_TIMEOUT.list);
    if (seq !== _tradesFetchSeq) return;   // 더 최근 조회가 있음 — 이 응답은 버린다
    _fillsAll  = data.fills || [];
    _fillsPage = 1;
    _renderTradeFills();
}

async function _fetchTradePnl(seq) {
    const params = new URLSearchParams({ start: _tradesStart, end: _tradesEnd, symbol: _tradesSym });
    const data   = await _fetchJson(`${API.tradePnl}?${params}`, null, FETCH_TIMEOUT.list);
    if (seq !== _tradesFetchSeq) return;   // 더 최근 조회가 있음 — 이 응답은 버린다
    _pnlAll  = data.rounds || [];
    _pnlPage = 1;
    _renderTradePnl();
}

// 페이지 이동 컨트롤 HTML (총 건수 + 이전/다음). 총 건수가 페이지 크기 이하면 빈 문자열.
function _tradePagerHtml(kind, page, total) {
    const totalPages = Math.max(1, Math.ceil(total / TRADES_PAGE_SIZE));
    if (total <= TRADES_PAGE_SIZE) {
        return `<div class="cs-trade-pager"><span class="cs-page-info">총 ${total.toLocaleString()}건</span></div>`;
    }
    return `<div class="cs-trade-pager">
        <button class="cs-btn cs-btn-secondary cs-btn-sm cs-page-btn" data-pager="${kind}" data-dir="prev" ${page <= 1 ? 'disabled' : ''}>이전</button>
        <span class="cs-page-info">
            <input type="number" class="cs-page-input" data-pager="${kind}" min="1" max="${totalPages}" value="${page}">
            / ${totalPages} 페이지 · 총 ${total.toLocaleString()}건
        </span>
        <button class="cs-btn cs-btn-secondary cs-btn-sm cs-page-btn" data-pager="${kind}" data-dir="next" ${page >= totalPages ? 'disabled' : ''}>다음</button>
    </div>`;
}

function _renderTradeFills() {
    const list = document.getElementById('trades-fills-list');
    if (!list) return;

    const fills = _fillsAll;
    if (fills.length === 0) {
        list.innerHTML = '<p class="cs-trade-empty">조회된 체결 내역이 없습니다</p>';
        return;
    }

    // 페이지 범위 보정 후 현재 페이지 슬라이스만 렌더 (요약/삭제는 전체 대상)
    const totalPages = Math.max(1, Math.ceil(fills.length / TRADES_PAGE_SIZE));
    _fillsPage = Math.min(Math.max(_fillsPage, 1), totalPages);
    const startIdx = (_fillsPage - 1) * TRADES_PAGE_SIZE;
    const pageItems = fills.slice(startIdx, startIdx + TRADES_PAGE_SIZE);

    const checkTh = _tradesDeleteMode ? '<th class="cs-trade-check-th"></th>' : '';
    const rows = pageItems.map(t => {
        const isSell   = t.side === 'sell';
        const sideCls  = isSell ? 'cs-trade-side-sell' : 'cs-trade-side-buy';
        const priceStr = t.filled_price > 0 ? Math.round(t.filled_price).toLocaleString() + '원' : '-';
        const qty      = t.quantity || 0;
        const qtyStr   = qty > 0 ? (qty < 1 ? qty.toFixed(6) : qty.toFixed(4)) : '-';
        const amtStr   = t.amount > 0 ? Math.round(t.amount).toLocaleString() + '원' : '-';
        const timeStr  = t.filled_at ? t.filled_at.slice(0, 19).replace('T', ' ') : '-';
        const checked  = _selectedOrderIds.has(t.id) ? 'checked' : '';
        const selCls   = _selectedOrderIds.has(t.id) ? ' class="cs-trade-row-selected"' : '';
        const checkTd  = _tradesDeleteMode
            ? `<td style="text-align:center"><input type="checkbox" class="cs-trade-check" data-order-id="${t.id}" ${checked}></td>`
            : '';
        const virtualTag = t.is_virtual ? ' <span class="cs-trade-virtual-tag" title="실제 거래소 주문 없이 차수만 기록된 가상 캐치업 매수입니다">가상</span>' : '';
        return `<tr${selCls}>
            ${checkTd}
            <td>${t.symbol}</td>
            <td class="${sideCls}">${isSell ? '매도' : '매수'}${virtualTag}</td>
            <td>${priceStr}</td>
            <td style="color:var(--cs-muted)">${qtyStr}</td>
            <td style="color:var(--cs-muted)">${amtStr}</td>
            <td style="color:var(--cs-muted)">${t.round_no ?? '-'}차</td>
            <td style="color:var(--cs-muted)">${timeStr}</td>
        </tr>`;
    }).join('');

    list.innerHTML = `<div class="cs-trades-table-wrap">
        <table class="cs-trade-table">
            <thead><tr>
                ${checkTh}
                <th>심볼</th><th>구분</th><th>체결가</th>
                <th>수량</th><th>주문금액</th><th>차수</th><th>체결시각</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>
    </div>${_tradePagerHtml('fills', _fillsPage, fills.length)}`;
}

function _renderTradePnl() {
    const list  = document.getElementById('trades-pnl-list');
    const sumEl = document.getElementById('trades-pnl-summary');
    if (!list) return;

    const rounds = _pnlAll;
    if (rounds.length === 0) {
        list.innerHTML = '<p class="cs-trade-empty">조회된 손익 내역이 없습니다</p>';
        if (sumEl) sumEl.style.display = 'none';
        return;
    }

    // ── 요약 통계 계산 ────────────────────────────────────────────────────────
    const nd    = new Date();
    const today = `${nd.getFullYear()}-${String(nd.getMonth()+1).padStart(2,'0')}-${String(nd.getDate()).padStart(2,'0')}`;
    let periodPnl = 0, todayPnl = 0, periodPairs = 0, todayPairs = 0, totalAmount = 0, periodFee = 0, periodPoints = 0;

    for (const r of rounds) {
        if (r.pnl != null) {
            periodPnl    += r.pnl;
            periodFee    += r.fee    || 0;
            periodPoints += r.points || 0;
            // 가상 캐치업 매수는 실제 거래소 주문이 아니므로 거래금액 집계에서 제외
            totalAmount += (r.buy_is_virtual ? 0 : (r.buy_amount || 0)) + (r.sell_amount || 0);
            periodPairs++;
            if ((r.filled_at || '').slice(0, 10) === today) {
                todayPnl += r.pnl;
                todayPairs++;
            }
        }
    }

    let hourlyAvg = 0;
    if (_tradesStart && _tradesEnd) {
        const hours = Math.max(1,
            (new Date(_tradesEnd   + 'T23:59:59') -
             new Date(_tradesStart + 'T00:00:00')) / 3600000);
        hourlyAvg = periodPnl / hours;
    }

    if (sumEl) {
        sumEl.style.display = '';
        sumEl.innerHTML = `<div class="cs-summary-section">
            <div class="cs-summary-row">
                <span class="cs-summary-label">기간 누적 손익</span>
                <span class="cs-summary-value ${_colorClass(periodPnl)}">${_sign(periodPnl)}${Math.round(periodPnl).toLocaleString()}원</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">오늘 손익</span>
                <span class="cs-summary-value ${_colorClass(todayPnl)}">${_sign(todayPnl)}${Math.round(todayPnl).toLocaleString()}원</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">시간당 평균 손익</span>
                <span class="cs-summary-value ${_colorClass(hourlyAvg)}">${_sign(hourlyAvg)}${Math.round(hourlyAvg).toLocaleString()}원</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">기간 완료 스플릿</span>
                <span class="cs-summary-value">${periodPairs.toLocaleString()}회</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">오늘 완료 스플릿</span>
                <span class="cs-summary-value">${todayPairs.toLocaleString()}회</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">발생 수수료(참고용)</span>
                <span class="cs-summary-value cs-cost-value">-${Math.round(periodFee).toLocaleString()}원</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">포인트 적립(비현금)</span>
                <span class="cs-summary-value cs-points-value">+${Math.round(periodPoints).toLocaleString()}원</span>
            </div>
            <div class="cs-summary-row">
                <span class="cs-summary-label">완료거래 매매금액</span>
                <span class="cs-summary-value">${Math.round(totalAmount).toLocaleString()}원</span>
            </div>
        </div>`;
    }

    // 페이지 범위 보정 후 현재 페이지 슬라이스만 렌더 (요약은 위에서 전체로 계산)
    const totalPages = Math.max(1, Math.ceil(rounds.length / TRADES_PAGE_SIZE));
    _pnlPage = Math.min(Math.max(_pnlPage, 1), totalPages);
    const startIdx = (_pnlPage - 1) * TRADES_PAGE_SIZE;
    const pageItems = rounds.slice(startIdx, startIdx + TRADES_PAGE_SIZE);

    const checkTh = _tradesDeleteMode ? '<th class="cs-trade-check-th"></th>' : '';
    const rows = pageItems.map(r => {
        const buyP   = r.buy_price  > 0 ? Math.round(r.buy_price).toLocaleString()  + '원' : '-';
        const sellP  = r.sell_price > 0 ? Math.round(r.sell_price).toLocaleString() + '원' : '-';
        const qty    = r.quantity || 0;
        const qtyStr = qty > 0 ? (qty < 1 ? qty.toFixed(6) : qty.toFixed(4)) : '-';
        const amtStr = r.buy_cost > 0 ? Math.round(r.buy_cost).toLocaleString() + '원' : '-';  // 체결금액 + 매수 수수료 (빗썸 정산금액)
        const timeStr = r.filled_at ? r.filled_at.slice(0, 19).replace('T', ' ') : '-';
        let pnlCls = 'cs-pnl-zero', pnlStr = '-';
        if (r.pnl != null) {
            pnlCls = r.pnl > 0 ? 'cs-pnl-positive' : (r.pnl < 0 ? 'cs-pnl-negative' : 'cs-pnl-zero');
            pnlStr = `${_sign(r.pnl)}${Math.round(r.pnl).toLocaleString()}원`;
        }
        const checked  = r.sell_id && _selectedOrderIds.has(r.sell_id) ? 'checked' : '';
        const selCls   = r.sell_id && _selectedOrderIds.has(r.sell_id) ? ' class="cs-trade-row-selected"' : '';
        const checkTd  = _tradesDeleteMode && r.sell_id
            ? `<td style="text-align:center"><input type="checkbox" class="cs-trade-check" data-order-id="${r.sell_id}" ${checked}></td>`
            : (_tradesDeleteMode ? '<td></td>' : '');
        return `<tr${selCls}>
            ${checkTd}
            <td>${r.symbol}</td>
            <td style="color:var(--cs-muted)">${r.round_no ?? '-'}차</td>
            <td class="cs-trade-side-buy">${buyP}</td>
            <td class="cs-trade-side-sell">${sellP}</td>
            <td style="color:var(--cs-muted)">${qtyStr}</td>
            <td style="color:var(--cs-muted)">${amtStr}</td>
            <td class="${pnlCls}">${pnlStr}</td>
            <td style="color:var(--cs-muted)">${timeStr}</td>
        </tr>`;
    }).join('');

    list.innerHTML = `<div class="cs-trades-table-wrap">
        <table class="cs-trade-table">
            <thead><tr>
                ${checkTh}
                <th>심볼</th><th>차수번호</th><th>매수가</th><th>매도가</th>
                <th>수량</th><th>매수금액</th><th>실현손익</th><th>체결시각</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>
    </div>${_tradePagerHtml('pnl', _pnlPage, rounds.length)}`;
}

// ── CSV 내보내기 ──────────────────────────────────────────────────────────────

function _csvCell(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function _downloadCsv(filename, headers, rows) {
    const lines = [headers, ...rows].map(row => row.map(_csvCell).join(','));
    const csv   = '﻿' + lines.join('\r\n');  // BOM: Windows 엑셀 한글 깨짐 방지
    const blob  = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url   = URL.createObjectURL(blob);
    const a     = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

function _tradesRangeLabel() {
    const sym = _tradesSym && _tradesSym !== 'all' ? _tradesSym : '전체';
    return `${sym}_${_tradesStart || '전체'}_${_tradesEnd || '전체'}`;
}

function _exportTradesCsv() {
    if (_tradesActiveSubTab === 'fills') {
        if (_fillsAll.length === 0) { _showAlert('내보낼 데이터가 없습니다.', 'warning'); return; }
        const headers = ['심볼', '구분', '체결가', '수량', '주문금액', '차수', '체결시각', '가상캐치업'];
        const rows = _fillsAll.map(t => [
            t.symbol,
            t.side === 'sell' ? '매도' : '매수',
            t.filled_price > 0 ? Math.round(t.filled_price) : '',
            t.quantity || '',
            t.amount > 0 ? Math.round(t.amount) : '',
            t.round_no ?? '',
            t.filled_at ? t.filled_at.slice(0, 19).replace('T', ' ') : '',
            t.is_virtual ? 'Y' : '',
        ]);
        _downloadCsv(`체결내역_${_tradesRangeLabel()}.csv`, headers, rows);
    } else if (_tradesActiveSubTab === 'pnl') {
        if (_pnlAll.length === 0) { _showAlert('내보낼 데이터가 없습니다.', 'warning'); return; }
        const headers = ['심볼', '차수', '매수가', '매도가', '수량', '매수금액', '실현손익', '체결시각'];
        const rows = _pnlAll.map(r => [
            r.symbol,
            r.round_no ?? '',
            r.buy_price  > 0 ? Math.round(r.buy_price)  : '',
            r.sell_price > 0 ? Math.round(r.sell_price) : '',
            r.quantity || '',
            r.buy_cost > 0 ? Math.round(r.buy_cost) : '',
            r.pnl != null ? Math.round(r.pnl) : '',
            r.filled_at ? r.filled_at.slice(0, 19).replace('T', ' ') : '',
        ]);
        _downloadCsv(`실현손익_${_tradesRangeLabel()}.csv`, headers, rows);
    }
}

// ── 설정 페이지 ───────────────────────────────────────────────────────────────

let _settingsLoaded = false;
let _membershipHistoryLoaded = false;
let _feeRateHistoryLoaded = false;

// 설정 항목 정의 — 입력칸 / 서버 현재값 / 표시 포맷을 한 곳에 모아두고,
// 저장 시 "실제로 바뀐 항목"만 골라 보낸다. 값이 그대로면 요청 자체를 보내지
// 않으므로 텔레그램에 "X → X" 같은 무의미한 변경 알림이 가지 않는다.
// secret: true 인 항목은 서버가 마스킹해서 내려주므로 비교가 불가능하다 —
// 입력칸에 무언가 적었을 때만 변경으로 본다.
const SETTINGS_SPECS = {
    access_key:  { id: 'settings-access-key',  label: '빗썸 Access Key',   secret: true },
    secret_key:  { id: 'settings-secret-key',  label: '빗썸 Secret Key',   secret: true },
    bot_token:   { id: 'settings-tg-token',    label: '텔레그램 Bot Token', secret: true },
    web_password:{ id: 'settings-web-password',label: '웹 접속 비밀번호',   secret: true },
    chat_id: {
        id: 'settings-tg-chat-id', label: '텔레그램 Chat ID',
        get: d => d?.telegram?.chat_id ?? '', parse: v => String(v ?? '').trim(),
        fmt: v => (v ? String(v) : '미설정'),
    },
    order_timeout: {
        id: 'settings-order-timeout', label: '미체결 자동취소',
        get: d => d?.strategy?.order_timeout, parse: v => parseInt(v, 10), fmt: v => `${v}초`,
    },
    price_poll_interval: {
        id: 'settings-poll-interval', label: '시세 조회 간격',
        get: d => d?.strategy?.price_poll_interval, parse: v => parseInt(v, 10), fmt: v => `${v}초`,
    },
    report_hour: {
        id: 'settings-report-hour', label: '결산 시각(시)',
        get: d => d?.report?.hour, parse: v => parseInt(v, 10), fmt: v => `${String(v).padStart(2, '0')}시`,
    },
    report_minute: {
        id: 'settings-report-minute', label: '결산 시각(분)',
        get: d => d?.report?.minute, parse: v => parseInt(v, 10), fmt: v => `${String(v).padStart(2, '0')}분`,
    },
    hourly_enabled: {
        id: 'settings-hourly-enabled', label: '정각 현황 알림', bool: true,
        get: d => d?.report?.hourly_enabled !== false, parse: v => !!v, fmt: v => (v ? '사용' : '중지'),
    },
    hourly_interval_hours: {
        id: 'settings-hourly-interval', label: '정각 현황 알림 간격',
        get: d => d?.report?.hourly_interval_hours, parse: v => parseInt(v, 10), fmt: v => `${v}시간`,
    },
    time_sync_interval_hours: {
        id: 'settings-timesync-interval', label: '시계 동기화 간격',
        get: d => d?.system?.time_sync_interval_hours, parse: v => parseInt(v, 10), fmt: v => `${v}시간`,
    },
    auto_rebase_interval_minutes: {
        id: 'settings-auto-rebase-interval', label: '자동 시작가 트레일링 간격',
        get: d => d?.strategy?.auto_rebase_interval_minutes, parse: v => parseInt(v, 10), fmt: v => `${v}분`,
    },
    membership: {
        id: 'settings-membership', label: '멤버십 등급',
        get: d => d?.exchange?.membership, parse: v => String(v || ''), fmt: v => String(v || '-'),
    },
    fee_rate: {
        id: 'settings-fee-rate', label: '거래 수수료율',
        get: d => d?.exchange?.fee_rate, parse: v => parseFloat(v), fmt: v => `${v}%`,
    },
    ip_whitelist: {
        id: 'settings-ip-whitelist', label: 'IP 화이트리스트', allowEmpty: true,
        get: d => (d?.security?.ip_whitelist || []).join(', '),
        parse: v => String(v ?? '').split(',').map(x => x.trim()).filter(Boolean).join(', '),
        fmt: v => (v ? v : '전체 허용'),
    },
};

// 지정한 항목들 중 실제로 바뀐 것만 모은다 → { payload, changes }
function _collectSettings(keys) {
    const payload = {};
    const changes = [];
    for (const key of keys) {
        const spec = SETTINGS_SPECS[key];
        const el   = document.getElementById(spec.id);
        if (!el) continue;

        if (spec.secret) {
            const v = (el.value || '').trim();
            if (!v) continue;                       // 미입력 = 변경 없음
            payload[key] = v;
            changes.push([spec.label, '기존 값', '새 값']);  // 값 자체는 표시하지 않음
            continue;
        }
        const raw = spec.bool ? el.checked : el.value;
        // 빈 칸은 "변경 없음"으로 본다 — 단 allowEmpty 항목(화이트리스트)은
        // 비우는 것 자체가 유의미한 변경(전체 허용)이라 그대로 진행한다.
        if (!spec.bool && !spec.allowEmpty && String(raw).trim() === '') continue;
        const next = spec.parse(raw);
        if (typeof next === 'number' && Number.isNaN(next)) continue;
        const prev = spec.parse(spec.get(_settingsData));
        if (String(prev) === String(next)) continue;
        payload[key] = next;
        changes.push([spec.label, spec.fmt(prev), spec.fmt(next)]);
    }
    return { payload, changes };
}

// 설정 그룹 저장 공통 흐름: 변경 판정 → 확인 팝업 → 저장
function _saveSettingsGroup(title, keys, { note = '', after = null } = {}) {
    if (!_settingsData) {
        _showAlert('설정을 불러오는 중입니다. 잠시 후 다시 시도해주세요.', 'warning');
        return;
    }
    const { payload, changes } = _collectSettings(keys);
    if (changes.length === 0) {
        _showAlert('변경된 항목이 없습니다.', 'info');
        return;
    }
    _confirmThen({
        title,
        body: `아래 항목을 변경합니다.\n\n${_changeLines(changes)}${note ? `\n\n${note}` : ''}`,
        onOk: async () => {
            const ok = await _saveSettings(payload);
            if (ok && after) after(payload);
        },
    });
}

function _initSettingsPage() {
    // 비밀번호 표시/숨기기 토글 (이벤트 위임)
    document.addEventListener('click', e => {
        const btn = e.target.closest('.cs-pwd-toggle');
        if (!btn) return;
        const inp = document.getElementById(btn.dataset.target);
        if (!inp) return;
        const showing = inp.type === 'text';
        inp.type = showing ? 'password' : 'text';
        btn.classList.toggle('cs-pwd-active', !showing);
    });

    _onClickBusy('settings-exchange-save', () => _saveSettingsGroup(
        '거래소 API 키 변경', ['access_key', 'secret_key'],
        { note: '변경 후 앱을 재시작해야 적용됩니다.' }));

    _onClickBusy('settings-telegram-save', () => _saveSettingsGroup(
        '텔레그램 설정 변경', ['bot_token', 'chat_id'],
        { note: 'Bot Token 변경은 앱 재시작 후 적용됩니다.' }));

    _onClickBusy('settings-telegram-test', _testTelegram);

    _onClickBusy('settings-strategy-save', () => _saveSettingsGroup(
        '매매 공통 설정 변경', ['order_timeout', 'price_poll_interval']));

    _onClickBusy('settings-report-save', () => _saveSettingsGroup(
        '일일 리포트 시각 변경', ['report_hour', 'report_minute']));

    _onClickBusy('settings-system-save', () => _saveSettingsGroup(
        '알림·시스템 주기 변경',
        ['hourly_enabled', 'hourly_interval_hours', 'time_sync_interval_hours',
         'auto_rebase_interval_minutes']));

    _onClickBusy('settings-security-save', () => _saveSettingsGroup(
        '접근 보안 설정 변경', ['web_password', 'ip_whitelist'],
        {
            note: '비밀번호를 변경하면 다른 기기의 기존 로그인 세션이 모두 해제됩니다.',
            after: () => {
                const pwdEl = document.getElementById('settings-web-password');
                if (pwdEl) pwdEl.value = '';
            },
        }));

    _onClickBusy('settings-membership-save', () => _saveSettingsGroup(
        '멤버십 등급 변경', ['membership'],
        {
            note: '이번 달 1일부터 적용되며, 지난 달까지의 손익 기록은 그대로 유지됩니다.',
            after: (payload) => {
                _applyTierColor(payload.membership);
                _membershipHistoryLoaded = false;
                _fetchMembershipHistory();
            },
        }));

    _onClickBusy('settings-fee-rate-save', () => _saveSettingsGroup(
        '거래 수수료율 변경', ['fee_rate'],
        {
            note: '오늘 날짜부터 적용되며, 과거 거래의 손익은 그 당시 요율로 계속 계산됩니다.',
            after: () => {
                _feeRateHistoryLoaded = false;
                _fetchFeeRateHistory();
            },
        }));
}

function _applyTierColor(name) {
    const hex = TIER_COLORS[name];
    if (!hex) return;
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    // 뱃지 글자색용 — 원색을 그대로 흰 배경 위 텍스트로 쓰면 대비가 약해(예: 오렌지/화이트
    // 등급 회색) 65% 밝기로 낮춰 WCAG AA(4.5:1) 대비를 확보한다.
    const tr = Math.round(r * 0.65), tg = Math.round(g * 0.65), tb = Math.round(b * 0.65);
    const root = document.documentElement;
    root.style.setProperty('--tier-color',      hex);
    root.style.setProperty('--tier-color-dim',  `rgba(${r},${g},${b},0.12)`);
    root.style.setProperty('--tier-color-mid',  `rgba(${r},${g},${b},0.35)`);
    root.style.setProperty('--tier-color-text', `rgb(${tr},${tg},${tb})`);
    const badge = document.getElementById('tier-badge-settings');
    if (badge) badge.textContent = name;
    // 모든 페이지 헤더 등급 뱃지 갱신 (탭과 무관하게 항상 일관 표시)
    document.querySelectorAll('.js-tier-badge').forEach(el => { el.textContent = name; });
    // 새로고침 깜빡임 방지용 캐시
    try { localStorage.setItem('cs-tier', name); } catch (_) {}
}

// 페이지 로드 시 등급을 즉시 적용한다 (설정 탭 진입 전에도 모든 탭에 일관 적용).
function _initTier() {
    // 1) 캐시된 등급 즉시 적용 — 새로고침 시 흰색 깜빡임 방지
    let cached = null;
    try { cached = localStorage.getItem('cs-tier'); } catch (_) {}
    if (cached) _applyTierColor(cached);
    // 2) 서버 권위값으로 갱신 (탭 진입 여부와 무관)
    _fetchJson('/api/settings')
        .then(data => {
            if (!_settingsData) _settingsData = data;
            const m = data?.exchange?.membership;
            if (m) _applyTierColor(m);
        })
        .catch(() => {});
}

async function _fetchSettings() {
    if (_settingsLoaded) return;
    try {
        const data = await _fetchJson('/api/settings');
        _settingsData = data;   // 저장 시 "바뀐 항목"을 가려내기 위한 기준값

        // 서버 접속 주소
        const ip   = data.server?.ip   || location.hostname;
        const port = data.server?.port || 5000;
        const url  = `http://${ip}:${port}`;
        const urlEl = document.getElementById('settings-server-url');
        if (urlEl) { urlEl.textContent = url; urlEl.href = url; }

        _setPlaceholder('settings-access-key', data.exchange?.access_key, '미설정');
        _setPlaceholder('settings-secret-key', data.exchange?.secret_key ? '****' : '', '미설정');
        _setPlaceholder('settings-tg-token',   data.telegram?.bot_token,  '미설정');

        const chatEl = document.getElementById('settings-tg-chat-id');
        if (chatEl) chatEl.value = data.telegram?.chat_id ?? '';

        _setNumVal('settings-order-timeout', data.strategy?.order_timeout);
        _setNumVal('settings-poll-interval', data.strategy?.price_poll_interval);
        _setNumVal('settings-report-hour',   data.report?.hour);
        _setNumVal('settings-report-minute', data.report?.minute);
        _setNumVal('settings-hourly-interval',   data.report?.hourly_interval_hours);
        _setNumVal('settings-timesync-interval', data.system?.time_sync_interval_hours);
        _setNumVal('settings-auto-rebase-interval', data.strategy?.auto_rebase_interval_minutes);
        const hourlyEnabledEl = document.getElementById('settings-hourly-enabled');
        if (hourlyEnabledEl) hourlyEnabledEl.checked = data.report?.hourly_enabled !== false;

        const memEl = document.getElementById('settings-membership');
        if (memEl && data.exchange?.membership) {
            memEl.value = data.exchange.membership;
            _applyTierColor(data.exchange.membership);
        }
        _setNumVal('settings-fee-rate', data.exchange?.fee_rate);

        // 접근 보안 상태
        const sec = data.security || {};
        const wlEl = document.getElementById('settings-ip-whitelist');
        if (wlEl) wlEl.value = (sec.ip_whitelist || []).join(', ');
        const secBadge = document.getElementById('security-status-badge');
        if (secBadge) {
            const active = sec.enabled && sec.has_password;
            secBadge.textContent = active ? '보안 활성' : '비활성';
            secBadge.className   = `cs-badge ${active ? 'on' : 'off'}`;
        }

        _settingsLoaded = true;
    } catch { _showAlert('설정을 불러오지 못했습니다.', 'danger'); }

    _fetchMembershipHistory();
    _fetchFeeRateHistory();
}

async function _fetchFeeRateHistory() {
    if (_feeRateHistoryLoaded) return;
    const list = document.getElementById('fee-rate-history-list');
    if (!list) return;
    try {
        const data = await _fetchJson('/api/settings/fee-rate-history');
        const rows = data.history || [];
        list.innerHTML = rows.length === 0 ? '' : rows.map(r => {
            const label = r.is_default ? '이력 기록 전 기본값' : `${r.effective_date}~`;
            return `<div class="cs-membership-history-row">
                <span class="cs-membership-history-month">${label}</span>
                <span class="cs-membership-history-tier">${r.fee_rate}%</span>
            </div>`;
        }).join('');
        _feeRateHistoryLoaded = true;
    } catch { /* 조용히 실패 — 부가 정보이므로 알림 없음 */ }
}

async function _fetchMembershipHistory() {
    if (_membershipHistoryLoaded) return;
    const list = document.getElementById('membership-history-list');
    if (!list) return;
    try {
        const data = await _fetchJson('/api/settings/membership-history');
        const rows = data.history || [];
        list.innerHTML = rows.length === 0 ? '' : rows.map(r => {
            let label;
            if (r.is_default) {
                label = '이력 기록 전 기본값';
            } else {
                const [y, m] = r.effective_month.split('-');
                label = `${y}년 ${parseInt(m)}월~`;
            }
            return `<div class="cs-membership-history-row">
                <span class="cs-membership-history-month">${label}</span>
                <span class="cs-membership-history-tier">${r.membership}</span>
            </div>`;
        }).join('');
        _membershipHistoryLoaded = true;
    } catch { /* 조용히 실패 — 부가 정보이므로 알림 없음 */ }
}

function _setPlaceholder(id, val, fallback) {
    const el = document.getElementById(id);
    if (el) el.placeholder = val || fallback || '';
}

function _setNumVal(id, val) {
    const el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = val;
}

// 변경된 항목만 담긴 payload를 저장한다. 성공 여부를 돌려준다.
async function _saveSettings(body) {
    if (!body || Object.keys(body).length === 0) {
        _showAlert('변경된 항목이 없습니다.', 'info');
        return false;
    }
    try {
        const resp = await _apiFetch('/api/settings', {
            method:  'POST',
            body:    JSON.stringify(body),
        });
        const data = await resp.json();
        _showAlert(data.message, data.ok ? (data.needs_restart ? 'warning' : 'success') : 'danger');
        if (data.ok) {
            _settingsLoaded = false;
            await _fetchSettings();
        }
        return !!data.ok;
    } catch {
        _showAlert('저장 중 오류가 발생했습니다.', 'danger');
        return false;
    }
}

async function _testTelegram() {
    try {
        const resp = await _apiFetch('/api/settings/telegram/test', { method: 'POST' });
        const data = await resp.json();
        _showAlert(data.message, data.ok ? 'success' : 'danger');
    } catch { _showAlert('전송 중 오류가 발생했습니다.', 'danger'); }
}

// ── 당겨서 새로고침 (모바일) ──────────────────────────────────────────────────
// 스크롤 컨테이너(#cs-main)가 최상단일 때 아래로 당기면 페이지를 새로고침한다.
// 폰에서는 주소창이 없거나(홈화면 바로가기/standalone) 접기 쉬워서 새로고침
// 수단이 사실상 없었다. 탭 상태는 sessionStorage에 남아 있어 그대로 복원된다.
const PTR_TRIGGER = 70;   // px — 이 이상 당기면 새로고침
const PTR_MAX     = 110;  // px — 표시기가 더 내려가지 않는 한계

function _initPullToRefresh() {
    const scroller = document.getElementById('cs-main');
    if (!scroller || !('ontouchstart' in window)) return;

    const ind = document.createElement('div');
    ind.className = 'cs-ptr';
    ind.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
        'stroke-linecap="round" stroke-linejoin="round">' +
        '<polyline points="19 12 12 19 5 12"/><line x1="12" y1="5" x2="12" y2="19"/></svg>';
    document.body.appendChild(ind);

    let startY = 0, startX = 0, pulling = false, locked = false, dist = 0;

    const place = (d, animate) => {
        ind.classList.toggle('cs-ptr-animating', !!animate);
        const shown = Math.min(d, PTR_MAX);
        ind.style.transform = `translateY(${shown - 48}px) rotate(${Math.min(180, d / PTR_TRIGGER * 180)}deg)`;
        ind.style.opacity = String(Math.min(1, d / PTR_TRIGGER));
    };

    const reset = () => {
        pulling = false;
        dist = 0;
        ind.classList.remove('cs-ptr-spinning');
        ind.classList.add('cs-ptr-animating');
        ind.style.transform = 'translateY(-48px)';
        ind.style.opacity = '0';
    };

    scroller.addEventListener('touchstart', e => {
        if (locked || e.touches.length !== 1) return;
        // 모달이 열려 있으면 개입하지 않는다
        if (document.querySelector('.modal.show')) return;
        if (scroller.scrollTop > 0) return;
        startY = e.touches[0].clientY;
        startX = e.touches[0].clientX;
        pulling = true;
        dist = 0;
    }, { passive: true });

    scroller.addEventListener('touchmove', e => {
        if (!pulling || locked) return;
        const dy = e.touches[0].clientY - startY;
        const dx = Math.abs(e.touches[0].clientX - startX);
        // 가로 스와이프(차트/표 가로스크롤)거나 위로 올리는 중이면 제스처를 넘긴다
        if (dy <= 0 || dx > Math.abs(dy)) { if (dist === 0) pulling = false; return; }
        if (scroller.scrollTop > 0) { reset(); return; }
        dist = dy * 0.5;   // 고무줄 느낌 — 실제 이동량의 절반만 반영
        if (dist > 6 && e.cancelable) e.preventDefault();
        place(dist, false);
    }, { passive: false });

    const finish = () => {
        if (!pulling || locked) { pulling = false; return; }
        if (dist >= PTR_TRIGGER) {
            locked = true;
            ind.classList.add('cs-ptr-animating', 'cs-ptr-spinning');
            ind.style.transform = 'translateY(22px)';
            ind.style.opacity = '1';
            location.reload();
            return;
        }
        reset();
    };

    scroller.addEventListener('touchend',    finish, { passive: true });
    scroller.addEventListener('touchcancel', reset,  { passive: true });
}
