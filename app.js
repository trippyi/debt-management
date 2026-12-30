/**
 * 利用・返済状況 Webアプリケーション
 * Googleスプレッドシート CSVデータ連携 & パース・可視化ロジック
 * 
 * - LocalStorageキャッシュ & バックグラウンド差分更新（高速化）
 * - 初回アクセス時ローディングサークル待機
 * - 超過利息発生中および発生1週間前予告時の2段仕様デザイン（カウントダウンは日数のみ）
 */

// Googleスプレッドシートの公開CSV URL
const CSV_URLS = {
  normal: 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQVCYqe59Zkq1-9vhu1MX_O8jnL84l_zAvUsyEAc5qrb6gUXG5LdoMYl3RLYSq19qAfeY7bawrSg1wb/pub?gid=1628160295&single=true&output=csv',
  pc: 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQVCYqe59Zkq1-9vhu1MX_O8jnL84l_zAvUsyEAc5qrb6gUXG5LdoMYl3RLYSq19qAfeY7bawrSg1wb/pub?gid=1173173588&single=true&output=csv'
};

// LocalStorage / SessionStorageのキー定義
const STORAGE_KEYS = {
  CSV_DATA_NORMAL: 'debt_management_csv_data',
  CSV_DATA_PC: 'debt_management_csv_data_pc',
  LAST_SYNC: 'debt_management_last_sync',
  ACTIVE_VIEW: 'debt_management_active_view'
};

// アプリケーションの状態管理オブジェクト
const state = {
  currentView: 'combined', // 'combined' | 'normal' | 'pc'
  datasets: {
    normal: null,
    pc: null
  },
  summary: createDefaultSummary(),
  usageList: [],
  tableUsageList: [],
  repaymentList: [],
  filteredUsageList: [],
  activeTab: 'usage',
  selectedStores: new Set(),
  allStores: [],
  sortOrder: 'date-asc', // デフォルト: 古い順
  searchQuery: '',
  hasShownInitialModal: false, // ページ初期ロード時のポップアップ表示判定フラグ
  charts: {
    store: null,
    monthly: null
  }
};

/**
 * サマリー初期オブジェクトを生成
 */
function createDefaultSummary() {
  return {
    totalUsed: 0,
    totalRepaid: 0,
    principalRepaid: 0,
    interestRepaid: 0,
    balance: 0,
    totalInterest: 0,
    totalOverdueInterest: 0,
    repayRate: 0,
    tomorrowInterest: 0,
    tomorrowNormalInterest: 0,
    tomorrowOverdueInterest: 0,
    tomorrowDetails: [],
    isNormalInterestExempt: false,
    exemptionRemainingDays: 0,
    exemptionDays: '0',
    exemptionAmount: 0,
    normalInterestRate: '20.00%',
    overdueInterestRate: '29.40%',
    isTwoTier: false, // 2段仕様表示フラグ（超過利息発生中、または1週間前予告時）
    hasOverdue: false, // 実際の期限超過分が存在するかどうか
    isWarningPreview: false, // 超過利息発生1週間前予告中かどうか
    overdueInfo: null, // 上段ブロック情報
    upcomingInfo: null, // 下段ブロック情報
    nextDue: {
      date: '-',
      amount: 0,
      countdown: '--',
      countdownClass: ''
    }
  };
}

// DOM要素の読み込み完了時に初期化
document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

/**
 * 初期表示ビューを決定
 * リロード時は直前のタブを維持し、URLアクセス時は「すべて」をデフォルトにする
 * @returns {'combined' | 'normal' | 'pc'}
 */
function resolveInitialView() {
  try {
    let navType = 'navigate';
    if (typeof performance !== 'undefined' && performance.getEntriesByType) {
      const navEntries = performance.getEntriesByType('navigation');
      if (navEntries && navEntries.length > 0 && navEntries[0].type) {
        navType = navEntries[0].type;
      }
    } else if (typeof performance !== 'undefined' && performance.navigation) {
      navType = performance.navigation.type === 1 ? 'reload' : 'navigate';
    }

    if (navType === 'reload') {
      const savedView = sessionStorage.getItem(STORAGE_KEYS.ACTIVE_VIEW);
      if (['combined', 'normal', 'pc'].includes(savedView)) {
        return savedView;
      }
    }
  } catch (err) {
    console.warn('初期タブ判定に失敗しました:', err);
  }
  return 'combined';
}

/**
 * ビュー切り替えボタンの選択状態を現在のビューと同期
 */
function syncViewButtons(viewName) {
  const viewButtons = document.querySelectorAll('.m3-segmented-btn[data-view]');
  viewButtons.forEach(btn => {
    const isActive = btn.getAttribute('data-view') === viewName;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
}

/**
 * アプリケーションの初期化
 * LocalStorageキャッシュの即時描画 & バックグラウンド差分更新
 */
function initApp() {
  state.currentView = resolveInitialView();
  try {
    sessionStorage.setItem(STORAGE_KEYS.ACTIVE_VIEW, state.currentView);
  } catch (err) {
    console.warn('表示タブの保存に失敗しました:', err);
  }
  syncViewButtons(state.currentView);

  setupEventListeners();

  // LocalStorageから前回キャッシュデータの読み込みを試行
  let cachedNormal = localStorage.getItem(STORAGE_KEYS.CSV_DATA_NORMAL);
  const cachedPc = localStorage.getItem(STORAGE_KEYS.CSV_DATA_PC);
  const cachedSyncTime = localStorage.getItem(STORAGE_KEYS.LAST_SYNC);

  // 古いキャッシュ（10/24返済未反映データ）を検知した場合は破棄して完全リフレッシュ
  if (cachedNormal && (!cachedNormal.includes('2026/10/24') || !cachedNormal.includes('8454'))) {
    localStorage.removeItem(STORAGE_KEYS.CSV_DATA_NORMAL);
    localStorage.removeItem(STORAGE_KEYS.LAST_SYNC);
    cachedNormal = null;
  }

  if (cachedNormal && cachedPc) {
    // キャッシュが存在する場合: 即座にパース・描画して表示を高速化 (0ms)
    try {
      state.datasets.normal = parseSingleCSV(cachedNormal);
      state.datasets.pc = parseSingleCSV(cachedPc);
      applyCurrentView();
      hideInitialLoader();
      
      if (cachedSyncTime) {
        const lastSyncEl = document.getElementById('last-sync-time');
        if (lastSyncEl) {
          lastSyncEl.textContent = `最終更新: ${cachedSyncTime} (キャッシュ)`;
        }
      }
      
      updateStatus(true, '同期確認中');
    } catch (cacheErr) {
      console.warn('キャッシュデータの復元に失敗しました:', cacheErr);
      showInitialLoader();
    }

    // バックグラウンドで最新データを取得し、差異があれば更新
    fetchData(true);
  } else {
    // 初回アクセス時などキャッシュが存在しない場合: ローディングサークルを表示して取得待機
    showInitialLoader();
    fetchData(false);
  }
  
  // 5分ごとの自動データ更新タイマー設定
  setInterval(() => {
    fetchData(true);
  }, 5 * 60 * 1000);
}

/**
 * 初回ローディングサークルの表示
 */
function showInitialLoader() {
  const loader = document.getElementById('initial-loader');
  if (loader) {
    loader.classList.remove('hidden', 'fade-out');
  }
}

/**
 * 初回ローディングサークルの非表示（フェードアウト）
 */
function hideInitialLoader() {
  const loader = document.getElementById('initial-loader');
  if (loader && !loader.classList.contains('hidden')) {
    loader.classList.add('fade-out');
    setTimeout(() => {
      loader.classList.add('hidden');
    }, 300);
  }
}

/**
 * イベントリスナーの登録
 */
function setupEventListeners() {
  // 手動更新ボタン
  const refreshBtn = document.getElementById('refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.CSV_DATA_NORMAL);
      localStorage.removeItem(STORAGE_KEYS.CSV_DATA_PC);
      fetchData(false);
    });
  }

  // ビュー切り替えボタン (通常 / パソコン / 統合)
  const viewButtons = document.querySelectorAll('.m3-segmented-btn[data-view]');
  viewButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const targetView = btn.getAttribute('data-view');
      if (targetView) {
        switchView(targetView);
      }
    });
  });

  // アラート閉じボタン
  const alertCloseBtn = document.getElementById('alert-close-btn');
  if (alertCloseBtn) {
    alertCloseBtn.addEventListener('click', () => {
      hideAlert();
    });
  }

  // タブ切り替えボタン
  const tabUsage = document.getElementById('tab-usage');
  const tabRepayment = document.getElementById('tab-repayment');
  if (tabUsage && tabRepayment) {
    tabUsage.addEventListener('click', () => switchTab('usage'));
    tabRepayment.addEventListener('click', () => switchTab('repayment'));
  }

  // 検索インプット
  const searchInput = document.getElementById('search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.searchQuery = e.target.value.trim().toLowerCase();
      applyFilters();
    });
  }

  // 店舗全選択/全解除ボタン
  const toggleAllBtn = document.getElementById('store-toggle-all-btn');
  if (toggleAllBtn) {
    toggleAllBtn.addEventListener('click', () => {
      toggleAllStores();
    });
  }

  // ソート選択
  const sortSelect = document.getElementById('sort-select');
  if (sortSelect) {
    sortSelect.value = state.sortOrder;
    sortSelect.addEventListener('change', (e) => {
      state.sortOrder = e.target.value;
      applyFilters();
    });
  }

  // 直近返済期限ポップアップの閉じるボタン
  const modalCloseBtn = document.getElementById('modal-close-btn');
  if (modalCloseBtn) {
    modalCloseBtn.addEventListener('click', () => {
      hideDueModal();
    });
  }

  // モーダル背景オーバーレイのクリックで閉じる
  const modalOverlay = document.getElementById('due-modal-overlay');
  if (modalOverlay) {
    modalOverlay.addEventListener('click', (e) => {
      if (e.target === modalOverlay) {
        hideDueModal();
      }
    });
  }

  // ESCキー押下でモーダルを閉じる
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideDueModal();
      hideTomorrowModal();
      hideUsageInterestModal();
    }
  });

  // サマリーカード「直近の返済期限」クリックでモーダル再表示
  const kpiCardDue = document.getElementById('kpi-card-due');
  if (kpiCardDue) {
    kpiCardDue.addEventListener('click', () => {
      showDueModal();
    });
  }

  // サマリーカード「明日の利息予定額」クリックで内訳モーダル表示
  const kpiCardTomorrow = document.getElementById('kpi-card-tomorrow');
  if (kpiCardTomorrow) {
    kpiCardTomorrow.addEventListener('click', () => {
      showTomorrowModal();
    });
  }

  // 明日の利息内訳モーダルの閉じるボタン・背景クリック
  const tomorrowModalCloseBtn = document.getElementById('tomorrow-modal-close-btn');
  if (tomorrowModalCloseBtn) {
    tomorrowModalCloseBtn.addEventListener('click', () => {
      hideTomorrowModal();
    });
  }

  const tomorrowModalOverlay = document.getElementById('tomorrow-modal-overlay');
  if (tomorrowModalOverlay) {
    tomorrowModalOverlay.addEventListener('click', (e) => {
      if (e.target === tomorrowModalOverlay) {
        hideTomorrowModal();
      }
    });
  }

  // 利用明細の店舗利息詳細モーダルの閉じるボタン・背景クリック
  const usageInterestCloseBtn = document.getElementById('usage-interest-modal-close-btn');
  if (usageInterestCloseBtn) {
    usageInterestCloseBtn.addEventListener('click', () => {
      hideUsageInterestModal();
    });
  }

  const usageInterestOverlay = document.getElementById('usage-interest-modal-overlay');
  if (usageInterestOverlay) {
    usageInterestOverlay.addEventListener('click', (e) => {
      if (e.target === usageInterestOverlay) {
        hideUsageInterestModal();
      }
    });
  }

  // 利用明細テーブル内の店舗名ボタンクリックで利息詳細モーダルを表示
  const usageTableBody = document.getElementById('usage-table-body');
  if (usageTableBody) {
    usageTableBody.addEventListener('click', (e) => {
      const btn = e.target.closest('.store-link-btn');
      if (!btn) return;
      const usageId = btn.getAttribute('data-usage-id');
      if (usageId) {
        showUsageInterestModal(usageId);
      }
    });
  }

  // ウィンドウリサイズ時にスクロールヒント判定を再実行
  window.addEventListener('resize', () => {
    checkScrollHint('usage-table-container', 'usage-scroll-hint');
    checkScrollHint('repayment-table-container', 'repayment-scroll-hint');
  });
}

/**
 * 単一CSV URLをキャッシュバスター付きで取得
 * @param {string} url - 対象CSV URL
 * @param {string|null} localFallback - ローカルフォールバックファイルパス
 */
async function fetchSingleCSV(url, localFallback = null) {
  const cacheBusterUrl = `${url}&_cb=${Date.now()}`;
  try {
    const response = await fetch(cacheBusterUrl, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`HTTPステータス: ${response.status}`);
    }
    return await response.text();
  } catch (networkError) {
    if (localFallback) {
      try {
        const localResp = await fetch(`${localFallback}?_cb=${Date.now()}`);
        if (localResp.ok) {
          return await localResp.text();
        }
      } catch (localErr) {
        throw networkError;
      }
    }
    throw networkError;
  }
}

/**
 * GoogleスプレッドシートのCSVデータ（通常シート・パソコンシート）を並列取得
 * @param {boolean} isBackground - バックグラウンド更新かどうか
 */
async function fetchData(isBackground = false) {
  updateStatus(true, '更新中');
  if (!isBackground) {
    showAlert('info', '更新中', '最新のデータを取得しています');
  }

  try {
    const [normalCsvText, pcCsvText] = await Promise.all([
      fetchSingleCSV(CSV_URLS.normal, './latest_csv.txt'),
      fetchSingleCSV(CSV_URLS.pc, null)
    ]);

    // LocalStorageに保存されている前回のCSVデータと比較
    const cachedNormal = localStorage.getItem(STORAGE_KEYS.CSV_DATA_NORMAL);
    const cachedPc = localStorage.getItem(STORAGE_KEYS.CSV_DATA_PC);
    const isDifferent = cachedNormal !== normalCsvText || cachedPc !== pcCsvText;

    const now = new Date();
    const timeString = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    if (isDifferent || !cachedNormal || !cachedPc) {
      // 差異がある場合、または初回取得時はLocalStorageを更新して画面再描画
      localStorage.setItem(STORAGE_KEYS.CSV_DATA_NORMAL, normalCsvText);
      localStorage.setItem(STORAGE_KEYS.CSV_DATA_PC, pcCsvText);
      localStorage.setItem(STORAGE_KEYS.LAST_SYNC, timeString);

      state.datasets.normal = parseSingleCSV(normalCsvText);
      state.datasets.pc = parseSingleCSV(pcCsvText);
      applyCurrentView();

      if (isBackground && cachedNormal && cachedPc) {
        showAlert('success', '更新完了', 'バックグラウンドで最新データを反映しました');
      } else if (!isBackground) {
        showAlert('success', '完了', 'データを正常に読み込みました');
      }
    } else {
      // 差異がない場合は再描画によるチラつきを防ぎ、同期ステータスのみ最新化
      localStorage.setItem(STORAGE_KEYS.LAST_SYNC, timeString);
      if (!isBackground) {
        showAlert('success', '完了', 'データは既に最新の状態です');
      }
    }

    updateStatus(false, '同期完了');

    // 更新日時表示
    const lastSyncEl = document.getElementById('last-sync-time');
    if (lastSyncEl) {
      lastSyncEl.textContent = `最終更新: ${timeString}`;
    }

  } catch (error) {
    console.error('データ取得エラー:', error);
    updateStatus(false, '取得失敗');

    const cachedNormal = localStorage.getItem(STORAGE_KEYS.CSV_DATA_NORMAL);
    const cachedPc = localStorage.getItem(STORAGE_KEYS.CSV_DATA_PC);
    if (cachedNormal && cachedPc) {
      showAlert('warning', 'オフライン表示', `最新のデータ取得に失敗したため前回の保存データを表示しています: ${error.message}`);
    } else {
      showAlert('error', 'エラー', `データの取得に失敗しました: ${error.message}`);
    }
  } finally {
    // 初回ローディングサークルを終了
    hideInitialLoader();
  }
}

/**
 * ビュー（通常 / パソコン / 統合）を切り替え
 * @param {'normal' | 'pc' | 'combined'} viewName
 */
function switchView(viewName) {
  if (!['normal', 'pc', 'combined'].includes(viewName)) return;
  if (state.currentView === viewName) return;

  state.currentView = viewName;
  try {
    sessionStorage.setItem(STORAGE_KEYS.ACTIVE_VIEW, viewName);
  } catch (err) {
    console.warn('表示タブの保存に失敗しました:', err);
  }

  syncViewButtons(viewName);

  applyCurrentView();
}

/**
 * 現在のビューに応じて表示用データセットを構築し、全エリアを再描画
 */
function applyCurrentView() {
  const normalData = state.datasets.normal;
  const pcData = state.datasets.pc;

  if (!normalData && !pcData) return;

  let activeDataset = null;
  if (state.currentView === 'pc') {
    // パソコンタブのみ総利用額・残額・返済率を未来分込みのシート全体値で表示
    activeDataset = pcData
      ? cloneDatasetWithSummary(pcData, pcData.plannedSummary || pcData.summary)
      : createEmptyDataset();
  } else if (state.currentView === 'combined') {
    activeDataset = buildCombinedDataset(normalData, pcData);
  } else {
    activeDataset = normalData
      ? cloneDatasetWithSummary(normalData, normalData.activeSummary || normalData.summary)
      : createEmptyDataset();
  }

  state.summary = activeDataset.summary;
  state.usageList = activeDataset.usageList;
  // パソコンタブの利用明細のみ未来の予定分も含めて全件表示する（計算には使わない）
  state.tableUsageList = state.currentView === 'pc' && pcData
    ? (pcData.allUsageList || pcData.usageList).map(item => ({ ...item }))
    : state.usageList;
  state.repaymentList = activeDataset.repaymentList;

  // 直近の返済期限および超過分・予告の集計（2段仕様判定）
  calculateNextDueDate();

  // 統合ビュー時は明日の利息を通常分・パソコン分それぞれの計算結果から合算
  if (state.currentView === 'combined' && normalData && pcData) {
    const normalInterest = calculateDatasetTomorrowInterest(normalData, 'normal-');
    const pcInterest = calculateDatasetTomorrowInterest(pcData, 'pc-');
    state.summary.tomorrowNormalInterest = normalInterest.tomorrowNormalInterest + pcInterest.tomorrowNormalInterest;
    state.summary.tomorrowOverdueInterest = normalInterest.tomorrowOverdueInterest + pcInterest.tomorrowOverdueInterest;
    state.summary.tomorrowInterest = state.summary.tomorrowNormalInterest + state.summary.tomorrowOverdueInterest;
    state.summary.tomorrowDetails = [...normalInterest.tomorrowDetails, ...pcInterest.tomorrowDetails];
    state.summary.isNormalInterestExempt = normalInterest.isNormalInterestExempt && pcInterest.isNormalInterestExempt;
    state.summary.exemptionRemainingDays = Math.min(normalInterest.exemptionRemainingDays, pcInterest.exemptionRemainingDays);
  }

  // 店舗リストの取得と全選択初期化
  state.allStores = [...new Set(state.tableUsageList.map(item => item.store))];
  state.selectedStores = new Set(state.allStores);

  // チェックボックスUIの生成
  populateStoreCheckboxes();

  // 画面の各領域を描画
  renderKPI();
  renderCharts();
  applyFilters();
  renderRepaymentTable();

  // ページを開いた初回のみ、直近の返済期限ポップアップを表示
  if (!state.hasShownInitialModal) {
    showDueModal();
    state.hasShownInitialModal = true;
  }
}

/**
 * 空データセットを生成
 */
function createEmptyDataset() {
  return {
    summary: createDefaultSummary(),
    usageList: [],
    repaymentList: []
  };
}

/**
 * データセットを指定サマリー付きでコピーして元データの破壊的変更を防止
 */
function cloneDatasetWithSummary(dataset, summarySource) {
  return {
    summary: {
      ...summarySource,
      nextDue: { ...summarySource.nextDue }
    },
    usageList: dataset.usageList.map(item => ({ ...item })),
    repaymentList: dataset.repaymentList.map(item => ({ ...item }))
  };
}

/**
 * 通常シートとパソコンシートを統合したデータセットを生成
 * （すべてタブのパソコン分のみ、TODAYまでに返済期限が来ているものだけ計算対象とする）
 */
function buildCombinedDataset(normalData, pcData) {
  const normal = normalData || createEmptyDataset();
  const pc = pcData || createEmptyDataset();
  const normalSummary = normal.activeSummary || normal.summary;
  const pcSummary = pc.dueSummary || pc.activeSummary || pc.summary;

  const summary = createDefaultSummary();
  summary.totalUsed = normalSummary.totalUsed + pcSummary.totalUsed;
  summary.principalRepaid = normalSummary.principalRepaid + pcSummary.principalRepaid;
  summary.balance = normalSummary.balance + pcSummary.balance;
  summary.totalInterest = normalSummary.totalInterest + pcSummary.totalInterest;
  summary.totalOverdueInterest = normalSummary.totalOverdueInterest + pcSummary.totalOverdueInterest;
  summary.repayRate = summary.totalUsed > 0 ? (summary.principalRepaid / summary.totalUsed) * 100 : 0;
  summary.normalInterestRate = normalData ? normalSummary.normalInterestRate : pcSummary.normalInterestRate;
  summary.overdueInterestRate = normalData ? normalSummary.overdueInterestRate : pcSummary.overdueInterestRate;
  summary.exemptionDays = normalData ? normalSummary.exemptionDays : pcSummary.exemptionDays;
  summary.exemptionAmount = normalData ? normalSummary.exemptionAmount : pcSummary.exemptionAmount;

  const usageList = [
    ...normal.usageList.map((item, idx) => ({ ...item, id: `normal-usage-${idx}` })),
    ...pc.usageList.map((item, idx) => ({ ...item, id: `pc-usage-${idx}` }))
  ];

  const repaymentList = [
    ...normal.repaymentList.map((item, idx) => ({ ...item, id: `normal-repay-${idx}` })),
    ...pc.repaymentList.map((item, idx) => ({ ...item, id: `pc-repay-${idx}` }))
  ].sort((a, b) => new Date(a.date) - new Date(b.date));

  const actualRepaidTotal = repaymentList.reduce((sum, item) => sum + item.amount, 0);
  summary.totalRepaid = actualRepaidTotal > 0 ? actualRepaidTotal : summary.principalRepaid;
  summary.interestRepaid = Math.max(0, summary.totalRepaid - summary.principalRepaid);

  return {
    summary,
    usageList,
    repaymentList
  };
}

/**
 * 指定データセット単体における明日の利息内訳を計算
 * @param {object} dataset - 対象データセット
 * @param {string} idPrefix - 統合ビュー時のID接頭辞
 */
function calculateDatasetTomorrowInterest(dataset, idPrefix = '') {
  const savedSummary = state.summary;
  const savedUsage = state.usageList;
  const savedRepay = state.repaymentList;

  const tempSummary = {
    ...dataset.summary,
    nextDue: { ...dataset.summary.nextDue }
  };

  state.summary = tempSummary;
  state.usageList = idPrefix
    ? dataset.usageList.map(item => ({ ...item, id: `${idPrefix}${item.id}` }))
    : dataset.usageList;
  state.repaymentList = dataset.repaymentList;

  calculateNextDueDate();

  const result = {
    tomorrowNormalInterest: state.summary.tomorrowNormalInterest,
    tomorrowOverdueInterest: state.summary.tomorrowOverdueInterest,
    tomorrowInterest: state.summary.tomorrowInterest,
    tomorrowDetails: state.summary.tomorrowDetails || [],
    isNormalInterestExempt: state.summary.isNormalInterestExempt,
    exemptionRemainingDays: state.summary.exemptionRemainingDays
  };

  state.summary = savedSummary;
  state.usageList = savedUsage;
  state.repaymentList = savedRepay;

  return result;
}

/**
 * CSVテキストをパースしてデータセットオブジェクトを生成
 * @param {string} csvText - 取得したCSV文字列
 * @returns {{ summary: object, activeSummary: object, plannedSummary: object, usageList: Array, repaymentList: Array }}
 */
function parseSingleCSV(csvText) {
  const lines = csvText.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
  
  const summary = createDefaultSummary();
  const usageList = [];
  const allUsageList = [];
  const repaymentList = [];

  let summaryFound = false;
  let hasFutureUsage = false;

  // 明細カラムの動的マッピング用変数
  let detailColMap = {
    usageDate: 0,
    dueDate: 1,
    store: 2,
    amount: 3,
    interestStartDate: 4,
    resolvedAmount: 5,
    interest: 6,
    overdueInterest: 7,
    balanceTotal: 8,
    isPaid: 9,
    repayDate: 10,
    repayAmount: 11
  };

  for (let i = 0; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    
    // サマリー行の解析 (「総利用額」が含まれるヘッダー行を検出)
    if (cols.includes('総利用額')) {
      const nextLine = lines[i + 1] ? parseCSVLine(lines[i + 1]) : [];
      
      const idxNormalRate = cols.indexOf('金利');
      const idxOverdueRate = cols.indexOf('超過金利');
      const idxTotalUsed = cols.indexOf('総利用額');
      const idxPrincipalRepaid = cols.indexOf('元金返済額');
      const idxBalance = cols.indexOf('残額');
      const idxInterest = cols.indexOf('利息合計');
      const idxOverdueInterest = cols.indexOf('超過利息合計');
      const idxRepayRate = cols.indexOf('返済率');
      const idxTomorrow = cols.indexOf('明日の利息');
      const idxExemption = cols.indexOf('免除ルール(日数)');
      const idxAmount = cols.indexOf('金額');

      // 金利の取得
      if (idxNormalRate !== -1 && nextLine[idxNormalRate] !== undefined && nextLine[idxNormalRate] !== '') {
        summary.normalInterestRate = nextLine[idxNormalRate];
      }
      if (idxOverdueRate !== -1 && nextLine[idxOverdueRate] !== undefined && nextLine[idxOverdueRate] !== '') {
        summary.overdueInterestRate = nextLine[idxOverdueRate];
      }

      // 総利用額 (D2)
      if (idxTotalUsed !== -1 && nextLine[idxTotalUsed] !== undefined) {
        summary.totalUsed = parseNumber(nextLine[idxTotalUsed]);
      }
      
      // 免除ルールの対象金額（スプレッドシートの「金額」列）
      if (idxAmount !== -1 && nextLine[idxAmount] !== undefined && nextLine[idxAmount] !== '') {
        summary.exemptionAmount = parseNumber(nextLine[idxAmount]);
      } else {
        summary.exemptionAmount = 2000;
      }

      // 元金返済額（スプレッドシートの「元金返済額」列）
      if (idxPrincipalRepaid !== -1 && nextLine[idxPrincipalRepaid] !== undefined) {
        summary.principalRepaid = parseNumber(nextLine[idxPrincipalRepaid]);
      }

      // 残額
      if (idxBalance !== -1 && nextLine[idxBalance] !== undefined) {
        summary.balance = parseNumber(nextLine[idxBalance]);
      }

      // 利息合計 (G2)
      if (idxInterest !== -1 && nextLine[idxInterest] !== undefined) {
        summary.totalInterest = parseNumber(nextLine[idxInterest]);
      }

      // 超過利息合計 (H2)
      if (idxOverdueInterest !== -1 && nextLine[idxOverdueInterest] !== undefined) {
        summary.totalOverdueInterest = parseNumber(nextLine[idxOverdueInterest]);
      }

      // 初期値としての総返済額（返済履歴明細の合計で確定）
      summary.totalRepaid = summary.principalRepaid;
      summary.interestRepaid = 0;

      // 返済率
      if (idxRepayRate !== -1 && nextLine[idxRepayRate] !== undefined) {
        const rateStr = nextLine[idxRepayRate] || '0';
        summary.repayRate = parseFloat(rateStr.replace('%', '')) || 0;
      }

      // 明日の利息
      if (idxTomorrow !== -1 && nextLine[idxTomorrow] !== undefined) {
        summary.tomorrowInterest = parseNumber(nextLine[idxTomorrow]);
      }

      // 免除ルール(日数)
      if (idxExemption !== -1 && nextLine[idxExemption] !== undefined) {
        summary.exemptionDays = nextLine[idxExemption] || '0';
      }

      summaryFound = true;
    }

    // 明細ヘッダー行の検出 (動的にカラム位置を取得)
    if (cols.includes('利用日')) {
      detailColMap.usageDate = cols.indexOf('利用日');
      detailColMap.dueDate = cols.indexOf('返済期限');
      detailColMap.store = cols.indexOf('利用店舗');
      detailColMap.amount = cols.indexOf('利用額');
      detailColMap.interestStartDate = cols.indexOf('利息発生日');
      detailColMap.resolvedAmount = cols.indexOf('解消済額');
      detailColMap.interest = cols.indexOf('利息');
      detailColMap.overdueInterest = cols.indexOf('超過利息');
      detailColMap.balanceTotal = cols.indexOf('残額計');
      detailColMap.isPaid = cols.indexOf('返済済み');
      detailColMap.repayDate = cols.indexOf('返済日');
      detailColMap.repayAmount = cols.indexOf('返済額');
      continue;
    }

    // 利用明細のパース
    const usageDateIdx = detailColMap.usageDate !== -1 ? detailColMap.usageDate : 0;
    // 返済期限はB列（ヘッダー動的取得）、利息発生日はE列（ヘッダー動的取得）を参照
    const dueDateIdx = detailColMap.dueDate !== -1 ? detailColMap.dueDate : 1;
    const interestStartDateIdx = detailColMap.interestStartDate !== -1 ? detailColMap.interestStartDate : 4;
    const storeIdx = detailColMap.store !== -1 ? detailColMap.store : 2;
    const amountIdx = detailColMap.amount !== -1 ? detailColMap.amount : 3;

    if (cols[usageDateIdx] && cols[usageDateIdx] !== '利用日' && isDate(cols[usageDateIdx])) {
      const usageDate = cols[usageDateIdx];
      const isFutureUsage = isFutureDate(usageDate);
      const dueDate = cols[dueDateIdx] && isDate(cols[dueDateIdx]) ? cols[dueDateIdx] : (cols[dueDateIdx] || '-');
      const interestStartDate = cols[interestStartDateIdx] && isDate(cols[interestStartDateIdx]) ? cols[interestStartDateIdx] : (cols[interestStartDateIdx] || '-');
      const storeName = cols[storeIdx] || '不明';
      const usageAmount = parseNumber(cols[amountIdx]);
      
      // 各行の返済状況（解消済額・通常利息・超過利息・残額計・返済済み）の取得
      const resolvedVal = detailColMap.resolvedAmount !== -1 ? cols[detailColMap.resolvedAmount] : '';
      const resolved = parseNumber(resolvedVal);
      
      const normalInterestVal = detailColMap.interest !== -1 ? cols[detailColMap.interest] : '';
      const normalInterest = parseNumber(normalInterestVal);

      const overdueInterestVal = detailColMap.overdueInterest !== -1 ? cols[detailColMap.overdueInterest] : '';
      const overdueInterest = parseNumber(overdueInterestVal);

      const balanceVal = detailColMap.balanceTotal !== -1 ? cols[detailColMap.balanceTotal] : '';
      const balance = parseNumber(balanceVal);

      const isPaidStr = detailColMap.isPaid !== -1 && cols[detailColMap.isPaid] ? String(cols[detailColMap.isPaid]).trim().toUpperCase() : '';
      const isPaid = isPaidStr === 'TRUE';

      // ステータス判定（返済済、一部返済済み、未納）
      let statusText = '未納';
      let statusKey = 'unpaid';

      if (isPaid || balance === 0 || (resolved >= usageAmount && resolved > 0)) {
        statusText = '返済済';
        statusKey = 'paid';
      } else if (resolved > 0) {
        statusText = '一部返済済み';
        statusKey = 'partial';
      } else {
        statusText = '未納';
        statusKey = 'unpaid';
      }

      if (usageAmount > 0) {
        const usageItem = {
          id: `usage-${allUsageList.length}`,
          date: usageDate,
          dueDate: dueDate,
          interestStartDate: interestStartDate,
          store: storeName,
          amount: usageAmount,
          resolvedAmount: resolved,
          interest: normalInterest,
          overdueInterest: overdueInterest,
          balance: balance,
          status: {
            text: statusText,
            key: statusKey
          }
        };
        allUsageList.push(usageItem);

        // TODAYより未来の利用日は計算・グラフ・直近返済期限の対象から除外
        if (isFutureUsage) {
          hasFutureUsage = true;
        } else {
          usageList.push({ ...usageItem, id: `usage-${usageList.length}` });
        }
      }
    }

    // 返済明細のパース
    const repayDateIdx = detailColMap.repayDate !== -1 ? detailColMap.repayDate : 10;
    const repayAmountIdx = detailColMap.repayAmount !== -1 ? detailColMap.repayAmount : 11;

    if (cols[repayDateIdx] && cols[repayDateIdx] !== '返済日' && isDate(cols[repayDateIdx])) {
      const repayDate = cols[repayDateIdx];
      const repayAmount = parseNumber(cols[repayAmountIdx]);
      
      if (repayAmount > 0) {
        repaymentList.push({
          id: `repay-${repaymentList.length}`,
          date: repayDate,
          amount: repayAmount
        });
      }
    }
  }

  // 返済履歴明細から正確な総返済額および利息返済額を算出（シート全体の予定サマリー）
  const actualRepaidTotal = repaymentList.reduce((sum, item) => sum + item.amount, 0);
  const plannedSummary = {
    ...summary,
    nextDue: { ...summary.nextDue }
  };

  if (actualRepaidTotal > 0) {
    plannedSummary.totalRepaid = actualRepaidTotal;
    plannedSummary.interestRepaid = Math.max(0, actualRepaidTotal - plannedSummary.principalRepaid);
  }

  // 万一サマリー行が見つからなかった場合の動的フォールバック計算
  if (!summaryFound) {
    const calcUsed = usageList.reduce((sum, item) => sum + item.amount, 0);
    const calcRepaid = repaymentList.reduce((sum, item) => sum + item.amount, 0);
    plannedSummary.totalUsed = calcUsed;
    plannedSummary.totalRepaid = calcRepaid;
    plannedSummary.principalRepaid = calcRepaid;
    plannedSummary.interestRepaid = 0;
    plannedSummary.balance = calcUsed - calcRepaid;
    plannedSummary.repayRate = calcUsed > 0 ? (calcRepaid / calcUsed) * 100 : 0;
  }

  // TODAY以前のみを集計対象とした実績サマリー（すべて・通常タブ用）
  const activeSummary = {
    ...plannedSummary,
    nextDue: { ...plannedSummary.nextDue }
  };
  if (hasFutureUsage) {
    const activeTotalUsed = usageList.reduce((sum, item) => sum + item.amount, 0);
    const activePrincipalRepaid = usageList.reduce((sum, item) => sum + Math.min(item.amount, item.resolvedAmount), 0);
    const activeBalance = usageList.reduce((sum, item) => sum + Math.max(0, item.amount - item.resolvedAmount), 0);
    const activeInterest = usageList.reduce((sum, item) => sum + item.interest, 0);
    const activeOverdueInterest = usageList.reduce((sum, item) => sum + item.overdueInterest, 0);

    activeSummary.totalUsed = activeTotalUsed;
    activeSummary.principalRepaid = activePrincipalRepaid;
    activeSummary.balance = activeBalance;
    activeSummary.totalInterest = activeInterest;
    activeSummary.totalOverdueInterest = activeOverdueInterest;
    activeSummary.repayRate = activeTotalUsed > 0 ? (activePrincipalRepaid / activeTotalUsed) * 100 : 0;
    if (actualRepaidTotal > 0) {
      activeSummary.totalRepaid = actualRepaidTotal;
      activeSummary.interestRepaid = Math.max(0, actualRepaidTotal - activePrincipalRepaid);
    }
  }

  // TODAYまでに利息発生日(E列)が来ている明細のみを集計したサマリー（すべてタブのパソコン分特別処理用）
  const dueItems = usageList.filter(item => isDate(item.interestStartDate) && !isFutureDate(item.interestStartDate));
  const dueSummary = {
    ...activeSummary,
    nextDue: { ...activeSummary.nextDue }
  };
  const dueTotalUsed = dueItems.reduce((sum, item) => sum + item.amount, 0);
  const duePrincipalRepaid = dueItems.reduce((sum, item) => sum + Math.min(item.amount, item.resolvedAmount), 0);
  const dueBalance = dueItems.reduce((sum, item) => sum + Math.max(0, item.amount - item.resolvedAmount), 0);
  const dueInterest = dueItems.reduce((sum, item) => sum + item.interest, 0);
  const dueOverdueInterest = dueItems.reduce((sum, item) => sum + item.overdueInterest, 0);
  dueSummary.totalUsed = dueTotalUsed;
  dueSummary.principalRepaid = duePrincipalRepaid;
  dueSummary.balance = dueBalance;
  dueSummary.totalInterest = dueInterest;
  dueSummary.totalOverdueInterest = dueOverdueInterest;
  dueSummary.repayRate = dueTotalUsed > 0 ? (duePrincipalRepaid / dueTotalUsed) * 100 : 0;

  return {
    summary: activeSummary,
    activeSummary,
    plannedSummary,
    dueSummary,
    usageList,
    allUsageList,
    repaymentList
  };
}

/**
 * 直近の返済期限と超過分、および超過利息予告（2段仕様、日数のみ）を計算
 */
function calculateNextDueDate() {
  // 未完済かつ有効な期限が存在する明細を抽出
  const unpaidItems = state.usageList.filter(item => 
    item.status.key !== 'paid' && 
    item.dueDate && 
    item.dueDate !== '-' && 
    isDate(item.dueDate)
  );

  if (unpaidItems.length === 0) {
    state.summary.isTwoTier = false;
    state.summary.hasOverdue = false;
    state.summary.isWarningPreview = false;
    state.summary.overdueInfo = null;
    state.summary.upcomingInfo = null;
    state.summary.nextDue = {
      date: '完済済',
      amount: 0,
      countdown: '未納なし',
      countdownClass: ''
    };
    state.summary.tomorrowInterest = 0;
    state.summary.tomorrowNormalInterest = 0;
    state.summary.tomorrowOverdueInterest = 0;
    state.summary.tomorrowDetails = [];
    state.summary.isNormalInterestExempt = false;
    state.summary.exemptionRemainingDays = 0;
    return;
  }

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  // 各明細の期日との差分日数を計算
  const itemsWithDiff = unpaidItems.map(item => {
    const parts = item.dueDate.split(/[\/\-]/);
    const targetDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    const diffTime = targetDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    
    return {
      ...item,
      targetDate,
      diffDays
    };
  });

  // 超過分 (diffDays < 0: 返済期限の翌日以降)
  const overdueItems = itemsWithDiff.filter(item => item.diffDays < 0);
  // 次回以降分 (diffDays >= 0: 本日以降が期日)
  const upcomingItems = itemsWithDiff.filter(item => item.diffDays >= 0);

  // 【ケース1: 超過利息発生中（超過分が存在する場合）】
  if (overdueItems.length > 0) {
    state.summary.hasOverdue = true;
    state.summary.isWarningPreview = false;

    // 期限日が古い順（最も超過日数が長い順）にソート
    overdueItems.sort((a, b) => a.targetDate.getTime() - b.targetDate.getTime());
    
    const earliestOverdueDate = overdueItems[0].dueDate;
    const overdueTotalAmount = overdueItems.reduce((sum, item) => sum + (item.balance > 0 ? item.balance : item.amount), 0);
    const maxOverdueDays = Math.abs(overdueItems[0].diffDays);

    state.summary.overdueInfo = {
      title: '期限超過分',
      date: earliestOverdueDate,
      amount: overdueTotalAmount,
      days: maxOverdueDays,
      text: `${maxOverdueDays}日 超過`,
      badgeClass: 'overdue'
    };

    if (upcomingItems.length > 0) {
      upcomingItems.sort((a, b) => a.targetDate.getTime() - b.targetDate.getTime());
      const nextDueDate = upcomingItems[0].dueDate;
      const nextDiffDays = upcomingItems[0].diffDays;
      const targetNextItems = upcomingItems.filter(item => item.dueDate === nextDueDate);
      const nextTotalAmount = targetNextItems.reduce((sum, item) => sum + (item.balance > 0 ? item.balance : item.amount), 0);

      let countdownText = '';
      let countdownClass = '';
      if (nextDiffDays > 3) {
        countdownText = `あと ${nextDiffDays} 日`;
        countdownClass = '';
      } else if (nextDiffDays > 0) {
        countdownText = `あと ${nextDiffDays} 日`;
        countdownClass = 'imminent';
      } else {
        countdownText = '本日が期日';
        countdownClass = 'overdue';
      }

      state.summary.upcomingInfo = {
        title: '次回期限分',
        date: nextDueDate,
        amount: nextTotalAmount,
        days: nextDiffDays,
        text: countdownText,
        badgeClass: countdownClass
      };

      state.summary.isTwoTier = true;
    } else {
      state.summary.upcomingInfo = null;
      state.summary.isTwoTier = false;
    }

  // 【ケース2: 超過分はなく、直近期日が1週間前予告期間（diffDays <= 7）の場合】
  // 超過利息発生中と同じデザイン（２段仕様）とし、カウントダウンも日数のみで表示
  } else if (upcomingItems.length > 0) {
    state.summary.hasOverdue = false;
    upcomingItems.sort((a, b) => a.targetDate.getTime() - b.targetDate.getTime());

    // ユニークな期日一覧を取得
    const uniqueDates = [...new Set(upcomingItems.map(item => item.dueDate))];
    const firstDate = uniqueDates[0];
    const firstItems = upcomingItems.filter(item => item.dueDate === firstDate);
    const firstAmount = firstItems.reduce((sum, item) => sum + (item.balance > 0 ? item.balance : item.amount), 0);
    const firstDiffDays = firstItems[0].diffDays;

    // 直近期日が7日以内の場合は超過利息発生予告として2段仕様にする
    if (firstDiffDays <= 7) {
      state.summary.isTwoTier = true;
      state.summary.isWarningPreview = true;

      const firstCountdownText = firstDiffDays === 0 ? '本日が期日' : `あと ${firstDiffDays} 日`;

      // 上の段: 直近期限分 (超過利息発生中と同じデザイン、警告赤バッジ)
      state.summary.overdueInfo = {
        title: '直近期限分',
        date: firstDate,
        amount: firstAmount,
        days: firstDiffDays,
        text: firstCountdownText,
        badgeClass: 'overdue' // 超過利息発生中と同様の赤バッジで目立たせる
      };

      // 下の段: 次回期限分（第2の期日がある場合）
      if (uniqueDates.length > 1) {
        const secondDate = uniqueDates[1];
        const secondItems = upcomingItems.filter(item => item.dueDate === secondDate);
        const secondAmount = secondItems.reduce((sum, item) => sum + (item.balance > 0 ? item.balance : item.amount), 0);
        const secondDiffDays = secondItems[0].diffDays;

        state.summary.upcomingInfo = {
          title: '次回期限分',
          date: secondDate,
          amount: secondAmount,
          days: secondDiffDays,
          text: `あと ${secondDiffDays} 日`,
          badgeClass: ''
        };
      } else {
        // 次回の期日がない場合
        state.summary.upcomingInfo = {
          title: '次回期限分',
          date: '未定',
          amount: 0,
          days: 0,
          text: '次回なし',
          badgeClass: ''
        };
      }
    } else {
      // 8日以上の平常時は1段表示
      state.summary.isTwoTier = false;
      state.summary.isWarningPreview = false;
      state.summary.overdueInfo = null;
      state.summary.upcomingInfo = null;
    }

    state.summary.nextDue = {
      date: firstDate,
      amount: firstAmount,
      countdown: `あと ${firstDiffDays} 日`,
      countdownClass: firstDiffDays <= 3 ? 'imminent' : ''
    };

  } else {
    state.summary.isTwoTier = false;
    state.summary.hasOverdue = false;
    state.summary.isWarningPreview = false;
    state.summary.overdueInfo = null;
    state.summary.upcomingInfo = null;
  }

  // 1段表示用フォールバック
  if (state.summary.hasOverdue && state.summary.overdueInfo) {
    state.summary.nextDue = {
      date: state.summary.overdueInfo.date,
      amount: state.summary.overdueInfo.amount,
      countdown: state.summary.overdueInfo.text,
      countdownClass: 'overdue'
    };
  }

  // 明日の利息の内訳計算（通常分・超過分）
  calculateTomorrowInterestBreakdown(itemsWithDiff);
}

/**
 * 直近n日以内の入金による利息免除ステータスを判定
 * 返済履歴から直近exemptionDays日以内の返済額合計がexemptionAmount以上かを検証
 * @returns {{ isExempt: boolean, remainingDays: number, recentTotal: number }}
 */
function getExemptionStatus() {
  const days = parseInt(state.summary.exemptionDays, 10) || 7;
  const targetAmount = state.summary.exemptionAmount || 2000;
  
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  let minDaysPassed = Infinity;
  let recentTotal = 0;

  state.repaymentList.forEach(item => {
    if (!item.date || !isDate(item.date)) return;
    const parts = item.date.split(/[\/\-]/);
    const rDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    const diffTime = today.getTime() - rDate.getTime();
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

    // 今日以前かつ直近days日以内の返済を合算
    if (diffDays >= 0 && diffDays <= days) {
      recentTotal += item.amount;
      if (diffDays < minDaysPassed) {
        minDaysPassed = diffDays;
      }
    }
  });

  const isExempt = recentTotal >= targetAmount;
  // 免除ルールの残り日数 (免除期間日数 - 最も直近の返済からの経過日数)
  const remainingDays = isExempt && minDaysPassed !== Infinity ? Math.max(0, days - minDaysPassed) : 0;

  return {
    isExempt,
    remainingDays,
    recentTotal
  };
}

/**
 * 明日の利息の内訳（通常利息・超過利息）を計算
 * 
 * - 超過利息は入金免除ルール等を無視した最上位ルールとして、
 *   本日が返済期限（翌日超過）またはすでに期限超過している未納分に対し、どんな状態でも必ず発生する。
 * - 逆に直近n日以内に入金があった場合、通常利息は免除（0円）。
 *   この場合は通常金利は加算せず、超過利息のみを発生させる。
 * - 免除ルールから外れる日数が経過した後は、通常利息も合算・表示される。
 * 
 * @param {Array} itemsWithDiff - 期限差分情報付きの未納明細リスト
 */
function calculateTomorrowInterestBreakdown(itemsWithDiff) {
  const normalRateNum = parseFloat(state.summary.normalInterestRate.replace('%', '')) / 100 || 0.20;
  const overdueRateNum = parseFloat(state.summary.overdueInterestRate.replace('%', '')) / 100 || 0.294;

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  // ① 明日超過利息が発生する未納明細: 返済期限が今日以前 (diffDays <= 0)
  // 本日が期日のものも本日未納なら明日から超過利息が発生する
  const tomorrowOverdueItems = itemsWithDiff.filter(item => item.diffDays <= 0);

  // ② 明日通常利息が発生する未納明細: 返済期限が明日以降 (diffDays > 0)
  const tomorrowUpcomingItems = itemsWithDiff.filter(item => item.diffDays > 0);

  // 直近n日以内の入金による利息免除判定
  const exemptionStatus = getExemptionStatus();
  state.summary.isNormalInterestExempt = exemptionStatus.isExempt;
  state.summary.exemptionRemainingDays = exemptionStatus.remainingDays;

  const tomorrowDetails = [];

  // 超過利息の計算（スプレッドシートJ2と同じく明細ごとに四捨五入して合算、免除ルール対象外）
  let overdueTotal = 0;
  tomorrowOverdueItems.forEach(item => {
    const p = item.amount - (item.resolvedAmount || 0);
    if (p <= 0) return;
    const overdueAmt = Math.round((p * overdueRateNum) / 365);
    overdueTotal += overdueAmt;
    tomorrowDetails.push({
      id: item.id,
      date: item.date,
      store: item.store,
      dueDate: item.dueDate,
      interestStartDate: item.interestStartDate,
      principal: p,
      normalInterest: 0,
      overdueInterest: overdueAmt,
      isNormalExempt: false
    });
  });
  state.summary.tomorrowOverdueInterest = overdueTotal;

  // 通常利息の計算（返済期限前の明細のうち利息発生日を過ぎているものから明細ごとに四捨五入して合算）
  let normalTotal = 0;
  tomorrowUpcomingItems.forEach(item => {
    if (item.interestStartDate && isDate(item.interestStartDate)) {
      const parts = item.interestStartDate.split(/[\/\-]/);
      const startDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
      if (today.getTime() < startDate.getTime()) {
        return;
      }
    }
    const p = item.amount - (item.resolvedAmount || 0);
    if (p <= 0) return;
    const normalAmt = exemptionStatus.isExempt ? 0 : Math.round((p * normalRateNum) / 365);
    normalTotal += normalAmt;
    tomorrowDetails.push({
      id: item.id,
      date: item.date,
      store: item.store,
      dueDate: item.dueDate,
      interestStartDate: item.interestStartDate,
      principal: p,
      normalInterest: normalAmt,
      overdueInterest: 0,
      isNormalExempt: exemptionStatus.isExempt
    });
  });
  state.summary.tomorrowNormalInterest = normalTotal;

  // 増加予定額が大きい順・利用日が古い順に整理
  tomorrowDetails.sort((a, b) => {
    const totalDiff = (b.overdueInterest + b.normalInterest) - (a.overdueInterest + a.normalInterest);
    if (totalDiff !== 0) return totalDiff;
    return new Date(a.date) - new Date(b.date);
  });
  state.summary.tomorrowDetails = tomorrowDetails;

  // 明日の合計利息予定額
  state.summary.tomorrowInterest = state.summary.tomorrowNormalInterest + state.summary.tomorrowOverdueInterest;
}

/**
 * 直近の返済期限ポップアップ（M3 Dialog）を表示
 * 超過利息発生中および発生1週間前予告時は2段仕様で統一
 */
function showDueModal() {
  const modalOverlay = document.getElementById('due-modal-overlay');
  const modalSingle = document.getElementById('modal-body-single');
  const modalMulti = document.getElementById('modal-body-multi');
  const modalCountdown = document.getElementById('modal-due-countdown');

  if (!modalOverlay) return;

  const { isTwoTier, overdueInfo, upcomingInfo, nextDue } = state.summary;

  if (isTwoTier && overdueInfo && upcomingInfo) {
    // 2段表示
    if (modalSingle) modalSingle.classList.add('hidden');
    if (modalMulti) modalMulti.classList.remove('hidden');

    // 2段表示時は全体の右上のカウントダウンバッジは非表示
    if (modalCountdown) {
      modalCountdown.style.display = 'none';
    }

    // 上の段: 期限超過分 / 直近期限分
    const elOverdueTitle = document.getElementById('modal-tier-overdue-title');
    const elOverdueDate = document.getElementById('modal-tier-overdue-date');
    const elOverdueAmount = document.getElementById('modal-tier-overdue-amount');
    const elOverdueCountdown = document.getElementById('modal-tier-overdue-countdown');

    if (elOverdueTitle) elOverdueTitle.textContent = overdueInfo.title || '期限超過分';
    if (elOverdueDate) elOverdueDate.textContent = overdueInfo.date;
    if (elOverdueAmount) elOverdueAmount.textContent = `¥${overdueInfo.amount.toLocaleString()}`;
    if (elOverdueCountdown) {
      elOverdueCountdown.textContent = overdueInfo.text;
      elOverdueCountdown.className = `countdown-tag ${overdueInfo.badgeClass || 'overdue'}`.trim();
    }

    // 下の段: 次回期限分
    const elUpcomingTitle = document.getElementById('modal-tier-upcoming-title');
    const elUpcomingDate = document.getElementById('modal-tier-upcoming-date');
    const elUpcomingAmount = document.getElementById('modal-tier-upcoming-amount');
    const elUpcomingCountdown = document.getElementById('modal-tier-upcoming-countdown');

    if (elUpcomingTitle) elUpcomingTitle.textContent = upcomingInfo.title || '次回期限分';
    if (elUpcomingDate) elUpcomingDate.textContent = upcomingInfo.date;
    if (elUpcomingAmount) elUpcomingAmount.textContent = upcomingInfo.amount > 0 ? `¥${upcomingInfo.amount.toLocaleString()}` : '-';
    if (elUpcomingCountdown) {
      elUpcomingCountdown.textContent = upcomingInfo.text;
      elUpcomingCountdown.className = `countdown-tag ${upcomingInfo.badgeClass || ''}`.trim();
    }

  } else {
    // 1段表示 (平常時)
    if (modalSingle) modalSingle.classList.remove('hidden');
    if (modalMulti) modalMulti.classList.add('hidden');

    const modalDueDate = document.getElementById('modal-due-date');
    const modalDueAmount = document.getElementById('modal-due-amount');

    if (modalDueDate) {
      modalDueDate.textContent = nextDue.date || '-';
    }
    if (modalDueAmount) {
      modalDueAmount.textContent = `¥${nextDue.amount.toLocaleString()}`;
    }
    if (modalCountdown) {
      modalCountdown.style.display = 'inline-flex';
      modalCountdown.textContent = nextDue.countdown || '--';
      modalCountdown.className = `countdown-tag ${nextDue.countdownClass || ''}`.trim();
    }
  }

  modalOverlay.classList.remove('hidden');
}

/**
 * 直近の返済期限ポップアップを閉じる
 */
function hideDueModal() {
  const modalOverlay = document.getElementById('due-modal-overlay');
  if (modalOverlay) {
    modalOverlay.classList.add('hidden');
  }
}

/**
 * 明日の利息予定額の内訳ポップアップを表示
 */
function showTomorrowModal() {
  const overlay = document.getElementById('tomorrow-modal-overlay');
  const body = document.getElementById('tomorrow-modal-body');
  if (!overlay || !body) return;

  const {
    tomorrowNormalInterest,
    tomorrowOverdueInterest,
    tomorrowDetails,
    normalInterestRate,
    overdueInterestRate,
    isNormalInterestExempt,
    exemptionDays,
    exemptionAmount
  } = state.summary;

  const normalRateEl = document.getElementById('tomorrow-modal-normal-rate');
  const overdueRateEl = document.getElementById('tomorrow-modal-overdue-rate');
  const normalTotalEl = document.getElementById('tomorrow-modal-normal-total');
  const overdueTotalEl = document.getElementById('tomorrow-modal-overdue-total');
  const noteEl = document.getElementById('tomorrow-modal-note');

  if (normalRateEl) normalRateEl.textContent = normalInterestRate || '20.00%';
  if (overdueRateEl) overdueRateEl.textContent = overdueInterestRate || '29.40%';
  if (normalTotalEl) normalTotalEl.textContent = `¥${tomorrowNormalInterest.toLocaleString()}`;
  if (overdueTotalEl) {
    overdueTotalEl.textContent = `¥${tomorrowOverdueInterest.toLocaleString()}`;
    overdueTotalEl.classList.toggle('highlight-due', tomorrowOverdueInterest > 0);
  }

  // 普通・超過ともに0円の明細は除外して表示
  const details = (tomorrowDetails || []).filter(
    item => item.normalInterest > 0 || item.overdueInterest > 0
  );

  if (details.length === 0) {
    body.innerHTML = `
      <tr>
        <td colspan="3" class="table-empty">明日増加予定の利息はありません</td>
      </tr>
    `;
  } else {
    body.innerHTML = details.map(item => {
      const normalClass = item.normalInterest > 0 ? 'detail-amount-normal' : '';
      const overdueClass = item.overdueInterest > 0 ? 'detail-amount-overdue' : '';
      const exemptTag = item.isNormalExempt ? '<span class="detail-exempt-tag">免除</span>' : '';
      return `
        <tr>
          <td>
            <div class="detail-store-name">${escapeHTML(item.store)}</div>
            <div class="detail-store-sub">${escapeHTML(item.date)} / 残元金 ¥${item.principal.toLocaleString()}</div>
          </td>
          <td class="text-right ${normalClass}">¥${item.normalInterest.toLocaleString()}${exemptTag}</td>
          <td class="text-right ${overdueClass}">¥${item.overdueInterest.toLocaleString()}</td>
        </tr>
      `;
    }).join('');
  }

  if (noteEl) {
    if (isNormalInterestExempt) {
      const formattedAmount = exemptionAmount > 0 ? `¥${exemptionAmount.toLocaleString()}` : '¥2,000';
      noteEl.textContent = `※直近${exemptionDays}日以内に${formattedAmount}以上の返済があるため通常金利は免除中（超過金利は免除対象外）。`;
      noteEl.classList.remove('hidden');
    } else {
      noteEl.textContent = '';
      noteEl.classList.add('hidden');
    }
  }

  overlay.classList.remove('hidden');
}

/**
 * 明日の利息予定額の内訳ポップアップを閉じる
 */
function hideTomorrowModal() {
  const overlay = document.getElementById('tomorrow-modal-overlay');
  if (overlay) {
    overlay.classList.add('hidden');
  }
}

/**
 * 利用明細の店舗クリック時に利息詳細ポップアップを表示
 * @param {string} usageId - 対象明細のID
 */
function showUsageInterestModal(usageId) {
  const overlay = document.getElementById('usage-interest-modal-overlay');
  if (!overlay) return;

  const item = state.tableUsageList.find(entry => entry.id === usageId);
  if (!item) return;

  const titleEl = document.getElementById('usage-interest-modal-title');
  const normalRateEl = document.getElementById('usage-modal-normal-rate');
  const overdueRateEl = document.getElementById('usage-modal-overdue-rate');
  const normalEl = document.getElementById('usage-interest-modal-normal');
  const overdueEl = document.getElementById('usage-interest-modal-overdue');
  const tomorrowNormalEl = document.getElementById('usage-interest-modal-tomorrow-normal');
  const tomorrowOverdueEl = document.getElementById('usage-interest-modal-tomorrow-overdue');

  if (titleEl) titleEl.textContent = item.store;
  if (normalRateEl) normalRateEl.textContent = state.summary.normalInterestRate || '20.00%';
  if (overdueRateEl) overdueRateEl.textContent = state.summary.overdueInterestRate || '29.40%';

  if (normalEl) normalEl.textContent = `¥${(item.interest || 0).toLocaleString()}`;
  if (overdueEl) {
    const overdueVal = item.overdueInterest || 0;
    overdueEl.textContent = `¥${overdueVal.toLocaleString()}`;
    overdueEl.classList.toggle('highlight-due', overdueVal > 0);
  }

  const tomorrowSectionEl = document.getElementById('usage-tomorrow-section');
  const tomorrowEntry = (state.summary.tomorrowDetails || []).find(d => d.id === item.id);
  const tNormal = tomorrowEntry ? tomorrowEntry.normalInterest : 0;
  const tOverdue = tomorrowEntry ? tomorrowEntry.overdueInterest : 0;
  const hasTomorrowIncrease = tNormal > 0 || tOverdue > 0;

  // 明日増加する金利がない場合はセクションごと非表示
  if (tomorrowSectionEl) {
    tomorrowSectionEl.classList.toggle('hidden', !hasTomorrowIncrease);
  }

  if (hasTomorrowIncrease) {
    const exemptText = tomorrowEntry && tomorrowEntry.isNormalExempt ? ' (免除中)' : '';
    if (tomorrowNormalEl) {
      tomorrowNormalEl.textContent = `¥${tNormal.toLocaleString()}${exemptText}`;
    }
    if (tomorrowOverdueEl) {
      tomorrowOverdueEl.textContent = `¥${tOverdue.toLocaleString()}`;
      tomorrowOverdueEl.classList.toggle('highlight-due', tOverdue > 0);
    }
  }

  overlay.classList.remove('hidden');
}

/**
 * 利用明細の店舗利息詳細ポップアップを閉じる
 */
function hideUsageInterestModal() {
  const overlay = document.getElementById('usage-interest-modal-overlay');
  if (overlay) {
    overlay.classList.add('hidden');
  }
}

/**
 * 簡易CSV行パース関数（カンマ区切りおよびダブルクォーテーションに対応）
 * @param {string} textLine 
 */
function parseCSVLine(textLine) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  
  for (let i = 0; i < textLine.length; i++) {
    const char = textLine[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += char;
    }
  }
  result.push(cur.trim());
  return result;
}

/**
 * 数値パースヘルパー (カンマ除去対応)
 */
function parseNumber(val) {
  if (!val) return 0;
  const cleaned = String(val).replace(/,/g, '').replace(/¥/g, '').trim();
  return parseFloat(cleaned) || 0;
}

/**
 * 日付判定ヘルパー (YYYY/MM/DD または YYYY-MM-DD 形式)
 */
function isDate(val) {
  if (!val) return false;
  return /^\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}$/.test(val.trim());
}

/**
 * TODAYより未来の日付かどうかを判定
 * @param {string} val - 日付文字列
 */
function isFutureDate(val) {
  if (!val || !isDate(val)) return false;
  const parts = val.trim().split(/[\/\-]/);
  const targetDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return targetDate.getTime() > today.getTime();
}

/**
 * KPIサマリーの描画
 */
function renderKPI() {
  const { 
    totalUsed, 
    totalRepaid, 
    principalRepaid, 
    interestRepaid, 
    balance, 
    totalInterest,
    totalOverdueInterest,
    repayRate, 
    tomorrowInterest, 
    tomorrowNormalInterest,
    tomorrowOverdueInterest,
    exemptionDays, 
    exemptionAmount, 
    normalInterestRate,
    overdueInterestRate,
    isTwoTier,
    hasOverdue, 
    overdueInfo, 
    upcomingInfo, 
    nextDue 
  } = state.summary;

  // 1: 総利用額 & 利息込み総返済額 (計算: D2 + G2 + H2)
  const elTotalUsed = document.getElementById('kpi-total-used');
  if (elTotalUsed) elTotalUsed.textContent = `¥${totalUsed.toLocaleString()}`;

  const elTotalWithInterest = document.getElementById('kpi-total-with-interest');
  if (elTotalWithInterest) {
    const fullRepayAmount = totalUsed + totalInterest + totalOverdueInterest;
    elTotalWithInterest.textContent = `(利息込: ¥${fullRepayAmount.toLocaleString()})`;
  }

  // 利用件数バッジ (上下中央位置)
  const elCountUsed = document.getElementById('kpi-count-used');
  if (elCountUsed) elCountUsed.textContent = `${state.usageList.length}件`;

  // 2: 総返済額
  const elTotalRepaid = document.getElementById('kpi-total-repaid');
  if (elTotalRepaid) elTotalRepaid.textContent = `¥${totalRepaid.toLocaleString()}`;
  const elPrincipal = document.getElementById('kpi-principal-repaid');
  if (elPrincipal) elPrincipal.textContent = `¥${principalRepaid.toLocaleString()}`;
  const elInterest = document.getElementById('kpi-interest-repaid');
  if (elInterest) elInterest.textContent = `¥${interestRepaid.toLocaleString()}`;

  // 3: 残額
  const elBalance = document.getElementById('kpi-balance');
  if (elBalance) elBalance.textContent = `¥${balance.toLocaleString()}`;

  // 4: 返済率
  const elRepayRate = document.getElementById('kpi-repay-rate');
  if (elRepayRate) elRepayRate.textContent = `${repayRate.toFixed(2)}%`;

  const clampedRate = Math.min(Math.max(repayRate, 0), 100);
  const progressBarFill = document.getElementById('progress-bar-fill');
  if (progressBarFill) {
    progressBarFill.style.width = `${clampedRate}%`;
  }

  // 5: 直近の返済期限 (超過利息発生中または予告時は2段表示)
  const dueSingleContainer = document.getElementById('due-single-container');
  const dueMultiContainer = document.getElementById('due-multi-container');

  if (isTwoTier && overdueInfo && upcomingInfo) {
    if (dueSingleContainer) dueSingleContainer.classList.add('hidden');
    if (dueMultiContainer) dueMultiContainer.classList.remove('hidden');

    // 上の段: 超過分 / 直近期限分 (返済額、日数、返済期限日)
    const elTierOverdueAmount = document.getElementById('kpi-tier-overdue-amount');
    const elTierOverdueDays = document.getElementById('kpi-tier-overdue-days');
    const elTierOverdueDate = document.getElementById('kpi-tier-overdue-date');

    if (elTierOverdueAmount) elTierOverdueAmount.textContent = `¥${overdueInfo.amount.toLocaleString()}`;
    if (elTierOverdueDays) {
      elTierOverdueDays.textContent = overdueInfo.text;
      elTierOverdueDays.className = `countdown-tag ${overdueInfo.badgeClass || 'overdue'}`.trim();
    }
    if (elTierOverdueDate) elTierOverdueDate.textContent = overdueInfo.date;

    // 下の段: 次の期限分 (返済額、あと何日、返済期限日)
    const elTierUpcomingAmount = document.getElementById('kpi-tier-upcoming-amount');
    const elTierUpcomingDays = document.getElementById('kpi-tier-upcoming-days');
    const elTierUpcomingDate = document.getElementById('kpi-tier-upcoming-date');

    if (elTierUpcomingAmount) elTierUpcomingAmount.textContent = upcomingInfo.amount > 0 ? `¥${upcomingInfo.amount.toLocaleString()}` : '-';
    if (elTierUpcomingDays) {
      elTierUpcomingDays.textContent = upcomingInfo.text;
      elTierUpcomingDays.className = `countdown-tag ${upcomingInfo.badgeClass || ''}`.trim();
    }
    if (elTierUpcomingDate) elTierUpcomingDate.textContent = upcomingInfo.date;

  } else {
    if (dueSingleContainer) dueSingleContainer.classList.remove('hidden');
    if (dueMultiContainer) dueMultiContainer.classList.add('hidden');

    const elDueDate = document.getElementById('kpi-due-date');
    if (elDueDate) elDueDate.textContent = nextDue.date;

    const elDueAmount = document.getElementById('kpi-due-amount');
    if (elDueAmount) elDueAmount.textContent = `¥${nextDue.amount.toLocaleString()}`;

    const elCountdown = document.getElementById('kpi-due-countdown');
    if (elCountdown) {
      elCountdown.textContent = nextDue.countdown;
      elCountdown.className = `countdown-tag ${nextDue.countdownClass}`.trim();
    }
  }

  // 6: 明日の利息予定額 (超過利息が発生する場合は専用表示、通常利息免除中は超過金利のみ表示)
  const tomorrowSingleContainer = document.getElementById('tomorrow-single-container');
  const tomorrowMultiContainer = document.getElementById('tomorrow-multi-container');
  const normalRow = document.getElementById('tomorrow-normal-row');
  const overdueRow = document.getElementById('tomorrow-overdue-row');

  const formattedAmount = exemptionAmount > 0 ? `¥${exemptionAmount.toLocaleString()}` : '¥2,000';
  const exemptionText = `直近${exemptionDays}日に${formattedAmount}円以上返済で免除`;

  // 超過利息が発生する場合（返済期限超過中、または本日が返済期限の未納明細が存在する場合）
  if (tomorrowOverdueInterest > 0) {
    if (tomorrowSingleContainer) tomorrowSingleContainer.classList.add('hidden');
    if (tomorrowMultiContainer) tomorrowMultiContainer.classList.remove('hidden');

    const elNormalRate = document.getElementById('kpi-normal-rate');
    const elOverdueRate = document.getElementById('kpi-overdue-rate');
    const elTomorrowNormal = document.getElementById('kpi-tomorrow-normal-interest');
    const elTomorrowOverdue = document.getElementById('kpi-tomorrow-overdue-interest');
    const elExemptionMulti = document.getElementById('kpi-exemption-rule-multi');

    if (elNormalRate) elNormalRate.textContent = normalInterestRate;
    if (elOverdueRate) elOverdueRate.textContent = overdueInterestRate;
    if (elTomorrowOverdue) elTomorrowOverdue.textContent = `¥${tomorrowOverdueInterest.toLocaleString()}`;
    if (elExemptionMulti) elExemptionMulti.textContent = exemptionText;

    // 超過利息発生中かつ直近n日以内に入金があった場合、通常利息は免除のため「超過金利のみ表示」
    // ルールから外れる日数経過（免除終了）後は通常金利も表示して2段表示
    if (state.summary.isNormalInterestExempt || tomorrowNormalInterest === 0) {
      if (normalRow) normalRow.style.display = 'none';
      if (overdueRow) overdueRow.style.display = 'flex';
    } else {
      if (normalRow) {
        normalRow.style.display = 'flex';
        if (elTomorrowNormal) elTomorrowNormal.textContent = `¥${tomorrowNormalInterest.toLocaleString()}`;
      }
      if (overdueRow) overdueRow.style.display = 'flex';
    }

  } else {
    // 超過利息が発生しない平常時 (1段表示)
    if (tomorrowSingleContainer) tomorrowSingleContainer.classList.remove('hidden');
    if (tomorrowMultiContainer) tomorrowMultiContainer.classList.add('hidden');

    const elTomorrow = document.getElementById('kpi-tomorrow-interest');
    if (elTomorrow) elTomorrow.textContent = `¥${tomorrowInterest.toLocaleString()}`;

    const elExemption = document.getElementById('kpi-exemption-rule');
    if (elExemption) elExemption.textContent = exemptionText;
  }

  // 件数バッジ更新
  const elUsageCount = document.getElementById('usage-count');
  if (elUsageCount) elUsageCount.textContent = state.tableUsageList.length;
  const elRepayCount = document.getElementById('repayment-count');
  if (elRepayCount) elRepayCount.textContent = state.repaymentList.length;
}

/**
 * 店舗フィルターのチェックボックス一覧生成
 */
function populateStoreCheckboxes() {
  const container = document.getElementById('store-checkbox-group');
  if (!container) return;

  container.innerHTML = '';

  state.allStores.forEach(store => {
    const isChecked = state.selectedStores.has(store);

    const label = document.createElement('label');
    label.className = 'store-checkbox-label';

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = store;
    input.checked = isChecked;

    input.addEventListener('change', (e) => {
      if (e.target.checked) {
        state.selectedStores.add(store);
      } else {
        state.selectedStores.delete(store);
      }
      updateToggleAllBtn();
      applyFilters();
    });

    label.appendChild(input);
    label.appendChild(document.createTextNode(store));
    container.appendChild(label);
  });

  updateToggleAllBtn();
}

/**
 * 全選択/全解除の切り替え
 */
function toggleAllStores() {
  const allSelected = state.selectedStores.size === state.allStores.length;

  if (allSelected) {
    state.selectedStores.clear();
  } else {
    state.selectedStores = new Set(state.allStores);
  }

  // チェックボックスDOMの状態更新
  const container = document.getElementById('store-checkbox-group');
  if (container) {
    const inputs = container.querySelectorAll('input[type="checkbox"]');
    inputs.forEach(input => {
      input.checked = !allSelected;
    });
  }

  updateToggleAllBtn();
  applyFilters();
}

/**
 * 全選択/全解除ボタンのテキスト更新
 */
function updateToggleAllBtn() {
  const btn = document.getElementById('store-toggle-all-btn');
  if (!btn) return;

  if (state.selectedStores.size === state.allStores.length) {
    btn.textContent = '全解除';
  } else {
    btn.textContent = '全選択';
  }
}

/**
 * フィルター・検索・ソートの適用
 */
function applyFilters() {
  let result = [...state.tableUsageList];

  // 店舗チェックボックスフィルター
  result = result.filter(item => state.selectedStores.has(item.store));

  // 検索クエリ
  if (state.searchQuery) {
    result = result.filter(item => 
      item.store.toLowerCase().includes(state.searchQuery) ||
      item.date.includes(state.searchQuery) ||
      (item.dueDate && item.dueDate.includes(state.searchQuery)) ||
      item.amount.toString().includes(state.searchQuery) ||
      item.status.text.includes(state.searchQuery)
    );
  }

  // ソート順 (デフォルト: 古い順 date-asc)
  result.sort((a, b) => {
    if (state.sortOrder === 'date-asc') {
      return new Date(a.date) - new Date(b.date);
    } else if (state.sortOrder === 'date-desc') {
      return new Date(b.date) - new Date(a.date);
    } else if (state.sortOrder === 'amount-desc') {
      return b.amount - a.amount;
    } else if (state.sortOrder === 'amount-asc') {
      return a.amount - b.amount;
    }
    return 0;
  });

  state.filteredUsageList = result;
  renderUsageTable();
}

/**
 * 利用明細テーブルの描画
 */
function renderUsageTable() {
  const tbody = document.getElementById('usage-table-body');
  if (!tbody) return;

  if (state.filteredUsageList.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" class="table-empty">該当する明細がありません</td>
      </tr>
    `;
    return;
  }

  let html = '';
  state.filteredUsageList.forEach(item => {
    // 一部返済済みの場合は返済済み額と残額を表示
    let detailHtml = '<span style="color:var(--md-sys-color-outline); font-size:var(--fs-table);">-</span>';
    if (item.status.key === 'partial') {
      detailHtml = `
        <div class="partial-amount-info">
          <span class="paid-part">済: ¥${item.resolvedAmount.toLocaleString()}</span>
          <span class="slash">/</span>
          <span class="remain-part">残: ¥${item.balance.toLocaleString()}</span>
        </div>
      `;
    } else if (item.status.key === 'paid') {
      detailHtml = `<span style="color:var(--md-sys-color-success); font-weight:500; font-size:var(--fs-table);">完済</span>`;
    }

    // 返済期限セルのスタイル判定（未完済かつ期日あり）
    const isOverdue = item.status.key !== 'paid' && item.dueDate && item.dueDate !== '-' && new Date(item.dueDate) < new Date();
    const dueDateClass = isOverdue ? 'due-date-cell highlight-due' : 'due-date-cell';

    html += `
      <tr>
        <td>${item.date}</td>
        <td>
          <button type="button" class="store-link-btn" data-usage-id="${escapeHTML(item.id)}">
            <span>${escapeHTML(item.store)}</span>
            <span class="material-symbols-outlined store-link-chevron">chevron_right</span>
          </button>
        </td>
        <td class="text-right" style="font-weight:500;">
          ¥${item.amount.toLocaleString()}
        </td>
        <td>
          <span class="status-indicator-text ${item.status.key}">
            <span class="dot"></span>
            ${item.status.text}
          </span>
        </td>
        <td>
          ${detailHtml}
        </td>
        <td>
          <span class="${dueDateClass}">${item.dueDate || '-'}</span>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  // テーブル描画後にスクロールヒント判定
  checkScrollHint('usage-table-container', 'usage-scroll-hint');
}

/**
 * 返済履歴テーブルの描画
 */
function renderRepaymentTable() {
  const tbody = document.getElementById('repayment-table-body');
  if (!tbody) return;

  if (state.repaymentList.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="2" class="table-empty">返済履歴はありません</td>
      </tr>
    `;
    return;
  }

  let html = '';
  state.repaymentList.forEach(item => {
    html += `
      <tr>
        <td>${item.date}</td>
        <td class="text-right" style="font-weight:500; color:var(--md-sys-color-on-surface);">
          ¥${item.amount.toLocaleString()}
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  // テーブル描画後にスクロールヒント判定
  checkScrollHint('repayment-table-container', 'repayment-scroll-hint');
}

/**
 * Chart.js グラフのレンダリング (M3 Tonal Palette)
 */
function renderCharts() {
  renderStoreChart();
  renderMonthlyChart();
}

/**
 * 店舗別支出割合（ドーナツチャート - M3パレット）
 * 利用額の多い順に12時の向きから時計回りに配置
 */
function renderStoreChart() {
  const canvas = document.getElementById('storeChart');
  if (!canvas) return;

  const storeTotals = {};
  state.usageList.forEach(item => {
    storeTotals[item.store] = (storeTotals[item.store] || 0) + item.amount;
  });

  // 利用額の多い順にソート（降順）
  const sortedStores = Object.entries(storeTotals).sort((a, b) => b[1] - a[1]);

  const labels = sortedStores.map(entry => entry[0]);
  const data = sortedStores.map(entry => entry[1]);

  // M3の計算されたトーンカラー
  const backgroundColors = [
    '#00639b', '#51606f', '#6b5778', '#146c2e', 
    '#7c5800', '#ba1a1a', '#006874', '#49454f',
    '#7d5260', '#386a20'
  ];

  if (state.charts.store) {
    state.charts.store.destroy();
  }

  state.charts.store = new Chart(canvas, {
    type: 'doughnut',
    data: {
      labels: labels,
      datasets: [{
        data: data,
        backgroundColor: labels.map((_, idx) => backgroundColors[idx % backgroundColors.length]),
        borderWidth: 2,
        borderColor: '#fdfcff'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      rotation: 0,
      circumference: 360,
      plugins: {
        legend: {
          position: 'right',
          labels: {
            color: '#49454f',
            font: {
              family: "'Roboto', 'Noto Sans JP', sans-serif",
              size: 11
            },
            boxWidth: 12,
            padding: 10
          }
        },
        tooltip: {
          callbacks: {
            label: function(context) {
              const label = context.label || '';
              const value = context.raw || 0;
              const total = context.chart.data.datasets[0].data.reduce((a, b) => a + b, 0);
              const percentage = total > 0 ? ((value / total) * 100).toFixed(1) : 0;
              return `${label}: ¥${value.toLocaleString()} (${percentage}%)`;
            }
          }
        }
      },
      cutout: '70%'
    }
  });
}

/**
 * 月別推移（複合グラフ - 利用額・返済額の棒グラフ + 残額推移の折れ線グラフ）
 */
function renderMonthlyChart() {
  const canvas = document.getElementById('monthlyChart');
  if (!canvas) return;

  // 月ごとの利用額集計
  const usageTotals = {};
  state.usageList.forEach(item => {
    const parts = item.date.split('/');
    if (parts.length >= 2) {
      const monthKey = `${parts[0]}/${parts[1]}`;
      usageTotals[monthKey] = (usageTotals[monthKey] || 0) + item.amount;
    }
  });

  // 月ごとの返済額（入金）集計
  const repaymentTotals = {};
  state.repaymentList.forEach(item => {
    const parts = item.date.split('/');
    if (parts.length >= 2) {
      const monthKey = `${parts[0]}/${parts[1]}`;
      repaymentTotals[monthKey] = (repaymentTotals[monthKey] || 0) + item.amount;
    }
  });

  // 全ての月（利用または返済が存在する月）を抽出して昇順ソート
  const rawMonths = [...new Set([...Object.keys(usageTotals), ...Object.keys(repaymentTotals)])].sort();

  // 動きが無かった月（利用も返済もなかった月）も含めて最古の月から最新月まで連続して生成
  let allMonths = [];
  if (rawMonths.length > 0) {
    const [startYearStr, startMonthStr] = rawMonths[0].split('/');
    const [lastYearStr, lastMonthStr] = rawMonths[rawMonths.length - 1].split('/');

    let startYear = parseInt(startYearStr, 10);
    let startMonth = parseInt(startMonthStr, 10);

    let endYear = parseInt(lastYearStr, 10);
    let endMonth = parseInt(lastMonthStr, 10);

    // 現在日時の月も範囲に含める（直近で動きが無かった月も表示するため）
    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth() + 1;

    if (curYear > endYear || (curYear === endYear && curMonth > endMonth)) {
      endYear = curYear;
      endMonth = curMonth;
    }

    let y = startYear;
    let m = startMonth;

    while (y < endYear || (y === endYear && m <= endMonth)) {
      allMonths.push(`${y}/${String(m).padStart(2, '0')}`);
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
    }
  }

  const usageData = allMonths.map(m => usageTotals[m] || 0);
  const repaymentData = allMonths.map(m => repaymentTotals[m] || 0);

  // 各月末時点での累計残額推移の計算（動きが無かった月も前月の残額を維持して推移）
  let cumulativeUsed = 0;
  let cumulativeRepaid = 0;
  const balanceData = allMonths.map(m => {
    cumulativeUsed += (usageTotals[m] || 0);
    cumulativeRepaid += (repaymentTotals[m] || 0);
    return Math.max(0, cumulativeUsed - cumulativeRepaid);
  });

  if (state.charts.monthly) {
    state.charts.monthly.destroy();
  }

  state.charts.monthly = new Chart(canvas, {
    data: {
      labels: allMonths,
      datasets: [
        {
          type: 'line',
          label: '残額推移',
          data: balanceData,
          borderColor: '#ba1a1a',
          backgroundColor: '#ba1a1a',
          borderWidth: 2,
          pointRadius: 2,
          pointHoverRadius: 4,
          pointBackgroundColor: '#ba1a1a',
          tension: 0.15,
          order: 1
        },
        {
          type: 'bar',
          label: '利用額',
          data: usageData,
          backgroundColor: '#00639b',
          borderRadius: 4,
          maxBarThickness: 22,
          order: 2
        },
        {
          type: 'bar',
          label: '返済額（入金）',
          data: repaymentData,
          backgroundColor: '#146c2e',
          borderRadius: 4,
          maxBarThickness: 22,
          order: 2
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: true,
          position: 'top',
          align: 'end',
          labels: {
            color: '#49454f',
            font: {
              family: "'Roboto', 'Noto Sans JP', sans-serif",
              size: 11
            },
            boxWidth: 12,
            padding: 10
          }
        },
        tooltip: {
          callbacks: {
            label: function(context) {
              const datasetLabel = context.dataset.label || '';
              return `${datasetLabel}: ¥${(context.raw || 0).toLocaleString()}`;
            }
          }
        }
      },
      scales: {
        x: {
          grid: {
            display: false
          },
          ticks: {
            autoSkip: allMonths.length > 14,
            maxTicksLimit: allMonths.length > 14 ? 12 : undefined,
            maxRotation: allMonths.length > 14 ? 45 : 0,
            color: '#79747e',
            font: {
              family: "'Roboto', 'Noto Sans JP', sans-serif",
              size: 11
            }
          }
        },
        y: {
          grid: {
            color: '#e6e0e9',
            drawBorder: false
          },
          ticks: {
            color: '#79747e',
            font: {
              family: "'Roboto', 'Noto Sans JP', sans-serif",
              size: 11
            },
            callback: function(val) {
              return '¥' + val.toLocaleString();
            }
          }
        }
      }
    }
  });
}

/**
 * タブ切り替え処理
 * @param {'usage' | 'repayment'} tabName 
 */
function switchTab(tabName) {
  state.activeTab = tabName;

  const tabUsage = document.getElementById('tab-usage');
  const tabRepayment = document.getElementById('tab-repayment');
  const contentUsage = document.getElementById('content-usage');
  const contentRepayment = document.getElementById('content-repayment');
  const usageControls = document.getElementById('usage-controls');

  if (tabName === 'usage') {
    tabUsage.classList.add('active');
    tabRepayment.classList.remove('active');
    contentUsage.classList.add('active');
    contentRepayment.classList.remove('active');
    if (usageControls) usageControls.style.display = 'block';
  } else {
    tabUsage.classList.remove('active');
    tabRepayment.classList.add('active');
    contentUsage.classList.remove('active');
    contentRepayment.classList.add('active');
    if (usageControls) usageControls.style.display = 'none';
  }
}

/**
 * ヘッダーの同期ステータス表示更新
 */
function updateStatus(isLoading, text) {
  const dot = document.querySelector('.status-dot');
  const label = document.getElementById('status-label');

  if (label) label.textContent = text;
  if (dot) {
    if (isLoading) {
      dot.style.backgroundColor = 'var(--md-sys-color-warning)';
    } else {
      dot.style.backgroundColor = 'var(--md-sys-color-success)';
    }
  }
}

/**
 * インライン通知メッセージの表示 (ポップアップalertを使用しないルール)
 */
function showAlert(type, title, message) {
  const alertEl = document.getElementById('inline-alert');
  const titleEl = document.getElementById('alert-title');
  const messageEl = document.getElementById('alert-message');

  if (!alertEl || !titleEl || !messageEl) return;

  alertEl.className = `inline-alert ${type}`;
  titleEl.textContent = title;
  messageEl.textContent = message;

  // 成功または情報メッセージは4秒後に自動消去
  if (type === 'success' || type === 'info') {
    setTimeout(() => {
      hideAlert();
    }, 4000);
  }
}

/**
 * インライン通知メッセージの非表示
 */
function hideAlert() {
  const alertEl = document.getElementById('inline-alert');
  if (alertEl) {
    alertEl.classList.add('hidden');
  }
}

/**
 * HTMLサニタイズヘルパー
 */
function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * テーブルの横スクロールが必要かどうかを判定し、必要な場合のみスクロールヒントを表示
 * @param {string} containerId - テーブルコンテナのID
 * @param {string} hintId - スクロールヒント要素のID
 */
function checkScrollHint(containerId, hintId) {
  const container = document.getElementById(containerId);
  const hint = document.getElementById(hintId);
  if (!container || !hint) return;

  // 横スクロールが必要かどうか判定（テーブル内容がコンテナの幅を超えている場合）
  const needsScroll = container.scrollWidth > container.clientWidth + 2;

  if (needsScroll) {
    hint.classList.add('visible');
  } else {
    hint.classList.remove('visible');
  }
}
