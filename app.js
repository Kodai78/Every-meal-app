(() => {
  'use strict';

  // ================= 定数・設定 =================
  const STORAGE_KEY = 'meal_planner_split_v1';
  const API_KEY_STORAGE = 'meal_planner_gemini_key';
  const MODEL_CACHE_STORAGE = 'meal_planner_gemini_model_v4';
  const FALLBACK_MODELS = [
    'gemini-flash-latest',
    'gemini-2.5-flash-lite',
    'gemini-3-flash-preview'
  ];

  // 文部科学省「日本食品標準成分表（八訂）」精白米（めし）100gあたり
  const RICE_PER_100G = {
    cal: 156,
    p: 2.5,
    f: 0.3,
    c: 37.1
  };

  const WEEKDAYS = [
    { key: 'mon', label: '月', full: '月曜日', isWeekday: true },
    { key: 'tue', label: '火', full: '火曜日', isWeekday: true },
    { key: 'wed', label: '水', full: '水曜日', isWeekday: true },
    { key: 'thu', label: '木', full: '木曜日', isWeekday: true },
    { key: 'fri', label: '金', full: '金曜日', isWeekday: true },
    { key: 'sat', label: '土', full: '土曜日', isWeekday: false },
    { key: 'sun', label: '日', full: '日曜日', isWeekday: false }
  ];

  const TIMINGS = [
    { key: 'breakfast', label: '🌅 朝食' },
    { key: 'lunch', label: '☀️ 昼食' },
    { key: 'dinner', label: '🌙 夕食' },
    { key: 'snack', label: '☕ 間食・その他' }
  ];

  // カロリー・栄養価算出の共通ルール
  const NUTRITION_SYSTEM_RULE = [
    'あなたは日本の食事・外食・栄養価に詳しい管理栄養士です。',
    '外食チェーン（サイゼリヤ、吉野家、マック等）・コンビニ商品・ラーメン（二郎系ラーメン等）・一般的な家庭料理について、公式栄養成分や一般的な1人前の実態データ、および文部科学省「日本食品標準成分表（八訂）」を基準に現実的で納得感のある大まかなカロリー(kcal)とPFC(g)を算出してください。',
    '料理名に分量指定がない場合は、日本で一般的な1人前（例：ラーメン二郎・全マシなら麺300g・ブタ2枚・ヤサイマシ・アブラマシ想定など）を基準にし、何を想定したかをメモに簡潔に記載してください。'
  ].join('\n');

  // ================= 状態管理 =================
  const defaultState = () => ({
    profile: {
      weight: 65.0,
      height: 170.0,
      age: 30,
      gender: 'male',
      activity: 1.55,
      goalOffset: 0,
      useManualTarget: false,
      manualTarget: 2000,
      dinnerRatio: 40,
      // クロスバイク通勤設定（片道 8.5km / 30分）
      commuteDistanceKm: 8.5,
      commuteMinutes: 30,
      commuteAutoWeekday: true,
      // 献立表（平日昼食）のご飯量調整設定
      lunchSheetRiceGrams: 260,
      lunchEatRiceGrams: 100
    },
    pantry: [],
    weeklyMenu: WEEKDAYS.reduce((acc, d) => {
      acc[d.key] = { name: '', ingredients: '', calories: 0, p: 0, f: 0, c: 0, breakdown: [], excluded: false };
      return acc;
    }, {}),
    weekdayLunches: {}, // { 'YYYY-MM-DD': { name, baseCal, baseP, baseF, baseC, riceType: 'normal'|'half'|'none'|'as_is'|'no_rice', note } }
    dailyLogs: {},      // { 'YYYY-MM-DD': [ { id, timing, name, calories, p, f, c, breakdown, photo, fromMenuDay, fromLunchDate } ] }
    commuteLogs: {},    // { 'YYYY-MM-DD': 'round' | 'oneway' | 'none' }
    weightHistory: []   // [ { date: 'YYYY-MM-DD', weight: 65.0 } ]
  });

  let state = loadState();
  let selectedDateStr = formatDate(new Date());
  let historyRange = 7;
  let currentMealDraftPhoto = '';
  let currentMealDraftBreakdown = [];
  let currentMealDraftNote = '';
  let editingDinnerDayKey = 'mon';
  let aiMenuDaySelection = {};
  let pendingReceiptItems = [];
  let pendingLunchSchedule = { year: new Date().getFullYear(), month: new Date().getMonth() + 1, items: [] };

  // ================= 日付ユーティリティ =================
  function formatDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function buildDateStr(year, month, day) {
    const y = Number(year);
    const m = String(Number(month)).padStart(2, '0');
    const d = String(Number(day)).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function parseDateStr(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }

  function isValidDateParts(year, month, day) {
    const dt = new Date(year, month - 1, day);
    return dt.getFullYear() === year && dt.getMonth() === month - 1 && dt.getDate() === day;
  }

  function isWeekdayDate(dateStr) {
    const dt = parseDateStr(dateStr);
    const day = dt.getDay(); // 0=Sun, 6=Sat
    return day >= 1 && day <= 5;
  }

  function getWeekdayLabelJP(dateStr) {
    const labels = ['日', '月', '火', '水', '木', '金', '土'];
    return labels[parseDateStr(dateStr).getDay()] || '';
  }

  function getCurrentWeekMap() {
    const today = new Date();
    const jsDay = today.getDay(); // 0=Sun, 1=Mon...
    const diffToMon = jsDay === 0 ? -6 : 1 - jsDay;
    const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() + diffToMon);
    return WEEKDAYS.map((wd, idx) => {
      const dt = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + idx);
      return {
        ...wd,
        dateStr: formatDate(dt),
        dayNum: dt.getDate(),
        monthDay: `${dt.getMonth() + 1}/${dt.getDate()}`
      };
    });
  }

  function findDayInfoByDate(dateStr) {
    const week = getCurrentWeekMap();
    return week.find(w => w.dateStr === dateStr) || null;
  }

  // ================= 保存・読み込み =================
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        profile: { ...base.profile, ...(parsed.profile || {}) },
        weeklyMenu: { ...base.weeklyMenu, ...(parsed.weeklyMenu || {}) },
        weekdayLunches: parsed.weekdayLunches && typeof parsed.weekdayLunches === 'object' ? parsed.weekdayLunches : {},
        dailyLogs: parsed.dailyLogs || {},
        commuteLogs: parsed.commuteLogs || {},
        pantry: Array.isArray(parsed.pantry) ? parsed.pantry : [],
        weightHistory: Array.isArray(parsed.weightHistory) ? parsed.weightHistory : []
      };
    } catch {
      return defaultState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      const dates = Object.keys(state.dailyLogs).sort();
      for (const dt of dates) {
        for (const item of state.dailyLogs[dt]) {
          if (item.photo) {
            item.photo = '';
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
              return;
            } catch { /* 続行 */ }
          }
        }
      }
    }
  }

  // ================= 献立表（平日昼食）のご飯量調整＆PFC計算 =================
  function getRiceConfig() {
    const p = state.profile;
    const sheetGrams = Math.max(50, Math.min(600, Number(p.lunchSheetRiceGrams) || 260));
    const eatGrams = Math.max(0, Math.min(600, Number(p.lunchEatRiceGrams ?? 100)));
    const halfSheetGrams = Math.round(sheetGrams / 2);
    return { sheetGrams, halfSheetGrams, eatGrams };
  }

  function calcAdjustedLunch(entry) {
    const { sheetGrams, halfSheetGrams, eatGrams } = getRiceConfig();
    const baseCal = Math.max(0, Math.round(Number(entry.baseCal) || 0));
    const baseP = Math.max(0, Number(entry.baseP) || 0);
    const baseF = Math.max(0, Number(entry.baseF) || 0);
    const baseC = Math.max(0, Number(entry.baseC) || 0);
    const riceType = entry.riceType || 'normal';

    let assumedSheetRice = 0;
    let actualEatRice = 0;
    let riceLabel = '調整なし（パン・麺等）';

    if (riceType === 'normal') {
      assumedSheetRice = sheetGrams;
      actualEatRice = eatGrams;
      riceLabel = `ご飯 ${sheetGrams}g→${eatGrams}g`;
    } else if (riceType === 'half') {
      assumedSheetRice = halfSheetGrams;
      actualEatRice = Math.min(eatGrams, halfSheetGrams);
      riceLabel = `半ライス ${halfSheetGrams}g→${actualEatRice}g`;
    } else if (riceType === 'no_rice') {
      assumedSheetRice = sheetGrams;
      actualEatRice = 0;
      riceLabel = `ご飯なし（${sheetGrams}g→0g）`;
    } else if (riceType === 'as_is') {
      assumedSheetRice = sheetGrams;
      actualEatRice = sheetGrams;
      riceLabel = `表通り（ご飯${sheetGrams}g）`;
    } else {
      assumedSheetRice = 0;
      actualEatRice = 0;
      riceLabel = '調整なし（パン・弁当等）';
    }

    const diffGrams = actualEatRice - assumedSheetRice;
    const diffCal = Math.round((diffGrams * RICE_PER_100G.cal) / 100);
    const diffP = (diffGrams * RICE_PER_100G.p) / 100;
    const diffF = (diffGrams * RICE_PER_100G.f) / 100;
    const diffC = (diffGrams * RICE_PER_100G.c) / 100;

    const calories = Math.max(50, Math.round(baseCal + diffCal));
    const p = Math.max(0, +(baseP + diffP).toFixed(1));
    const f = Math.max(0, +(baseF + diffF).toFixed(1));
    const c = Math.max(0, +(baseC + diffC).toFixed(1));

    const totalMacroCal = p * 4 + f * 9 + c * 4;
    const pRatio = totalMacroCal > 0 ? Math.round(((p * 4) / totalMacroCal) * 100) : 0;
    const fRatio = totalMacroCal > 0 ? Math.round(((f * 9) / totalMacroCal) * 100) : 0;
    const cRatio = totalMacroCal > 0 ? Math.max(0, 100 - pRatio - fRatio) : 0;

    return {
      baseCal,
      calories,
      p,
      f,
      c,
      diffGrams,
      diffCal,
      riceType,
      riceLabel,
      pRatio,
      fRatio,
      cRatio
    };
  }

  // すでにその日の記録に入っている献立表昼食があれば、最新のご飯量計算で同期更新する
  function syncLoggedLunchForDate(dateStr) {
    const entry = state.weekdayLunches[dateStr];
    const logs = state.dailyLogs[dateStr];
    if (!entry || !Array.isArray(logs)) return;
    const adj = calcAdjustedLunch(entry);
    logs.forEach(item => {
      if (item.fromLunchDate === dateStr) {
        item.name = buildLunchLogName(entry, adj);
        item.calories = adj.calories;
        item.p = adj.p;
        item.f = adj.f;
        item.c = adj.c;
      }
    });
  }

  function syncAllLoggedLunches() {
    Object.keys(state.weekdayLunches).forEach(ds => syncLoggedLunchForDate(ds));
  }

  function buildLunchLogName(entry, adj) {
    const suffix = adj.diffGrams !== 0 ? `（${adj.riceLabel}）` : '';
    return `${entry.name}${suffix}`;
  }

  // ================= 自転車通勤＆カロリー＆PFC計算 =================
  function estimateCyclingMets(speedKmh) {
    if (speedKmh < 13) return 4.0;
    if (speedKmh < 16) return 5.8;
    if (speedKmh < 19.3) return 6.8; // 8.5km / 30分 = 17.0km/h → 6.8 METs
    if (speedKmh < 22.5) return 8.0;
    return 10.0;
  }

  function getCommuteSpec() {
    const p = state.profile;
    const distKm = Math.max(0.5, Number(p.commuteDistanceKm) || 8.5);
    const mins = Math.max(5, Number(p.commuteMinutes) || 30);
    const hoursOneWay = mins / 60;
    const speedKmh = +(distKm / hoursOneWay).toFixed(1);
    const grossMets = estimateCyclingMets(speedKmh);
    const netMets = Math.max(1.0, +(grossMets - 1.0).toFixed(1));
    const weight = Math.max(20, Number(p.weight) || 65);
    const onewayCal = Math.round(netMets * weight * hoursOneWay * 1.05);
    const roundCal = Math.round(netMets * weight * (hoursOneWay * 2) * 1.05);

    return { distKm, mins, speedKmh, grossMets, netMets, onewayCal, roundCal };
  }

  function getCommuteModeForDate(dateStr) {
    const saved = state.commuteLogs[dateStr];
    if (saved === 'round' || saved === 'oneway' || saved === 'none') {
      return saved;
    }
    const autoOn = state.profile.commuteAutoWeekday !== false;
    return (autoOn && isWeekdayDate(dateStr)) ? 'round' : 'none';
  }

  function getCommuteCaloriesForDate(dateStr) {
    const mode = getCommuteModeForDate(dateStr);
    const spec = getCommuteSpec();
    if (mode === 'round') return spec.roundCal;
    if (mode === 'oneway') return spec.onewayCal;
    return 0;
  }

  function calcMetrics(dateStr = selectedDateStr) {
    const p = state.profile;
    const base = 10 * p.weight + 6.25 * p.height - 5 * p.age;
    const bmr = Math.round(p.gender === 'male' ? base + 5 : base - 161);
    const tdee = Math.round(bmr * p.activity);
    const autoBaseTarget = Math.max(1200, tdee + Number(p.goalOffset));
    const baseTarget = p.useManualTarget ? Math.max(1000, Number(p.manualTarget) || autoBaseTarget) : autoBaseTarget;

    const commuteCal = getCommuteCaloriesForDate(dateStr);
    const target = baseTarget + commuteCal;

    const targetP = Math.round((target * 0.2) / 4);
    const targetF = Math.round((target * 0.25) / 9);
    const targetC = Math.round((target * 0.55) / 4);
    const dinnerGuide = Math.round((baseTarget * (p.dinnerRatio || 40)) / 100);
    return { bmr, tdee, baseTarget, commuteCal, target, targetP, targetF, targetC, dinnerGuide };
  }

  // ================= UI ヘルパー =================
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function setLoading(show, text = 'AIがカロリー計算中...') {
    $('#loading-text').textContent = text;
    $('#loading-overlay').classList.toggle('hidden', !show);
  }

  function openModal(id) { $(`#${id}`).classList.remove('hidden'); }
  function closeModal(id) { $(`#${id}`).classList.add('hidden'); }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function openEiyouKeisan(keyword = '') {
    const q = keyword.trim();
    const url = q
      ? `https://www.google.com/search?q=${encodeURIComponent('site:eiyoukeisan.com ' + q)}`
      : 'https://www.eiyoukeisan.com/';
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  // ================= 動的UI注入（自転車通勤＆平日昼食献立表：index.html編集不要） =================
  function ensureDynamicUI() {
    // 1. 「食事管理」タブ：自転車通勤カード
    if (!$('#commute-toggle-card')) {
      const card = document.createElement('div');
      card.id = 'commute-toggle-card';
      card.style.cssText = [
        'background:#f0fdf4',
        'border:1px solid #bbf7d0',
        'border-radius:14px',
        'padding:11px 13px',
        'margin:10px 0 10px',
        'display:flex',
        'align-items:center',
        'justify-content:space-between',
        'gap:10px'
      ].join(';');

      card.innerHTML = `
        <label style="display:flex;align-items:center;gap:10px;cursor:pointer;flex:1;min-width:0;">
          <input type="checkbox" id="chk-daily-commute" style="width:20px;height:20px;accent-color:#059669;flex-shrink:0;cursor:pointer;" />
          <div style="min-width:0;">
            <div style="font-size:13px;font-weight:700;color:#065f46;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span>🚲 自転車通勤の消費を追加</span>
              <span id="commute-cal-pill" style="background:#059669;color:#fff;font-size:11px;padding:1px 7px;border-radius:999px;">+0 kcal</span>
            </div>
            <div id="commute-desc-text" style="font-size:11px;color:#047857;margin-top:2px;">往復 17.0km（60分・クロスバイク）</div>
          </div>
        </label>
        <div id="commute-trip-toggle" style="display:flex;background:#dcfce7;border-radius:8px;padding:2px;flex-shrink:0;">
          <button type="button" data-trip="round" style="border:none;border-radius:6px;padding:4px 8px;font-size:11px;font-weight:700;cursor:pointer;">往復</button>
          <button type="button" data-trip="oneway" style="border:none;border-radius:6px;padding:4px 8px;font-size:11px;font-weight:700;cursor:pointer;">片道</button>
        </div>
      `;

      const linkedBox = $('#linked-dinner-box');
      if (linkedBox && linkedBox.parentNode) {
        linkedBox.parentNode.insertBefore(card, linkedBox);
      } else {
        const mealSections = $('#daily-meal-sections');
        if (mealSections && mealSections.parentNode) {
          mealSections.parentNode.insertBefore(card, mealSections);
        }
      }
    }

    // 2. 「食事管理」タブ：平日昼食（献立表）連動カード
    if (!$('#linked-lunch-box')) {
      const lunchBox = document.createElement('div');
      lunchBox.id = 'linked-lunch-box';
      lunchBox.style.cssText = [
        'background:#fffbeb',
        'border:1px solid #fde68a',
        'border-radius:14px',
        'padding:12px 13px',
        'margin:0 0 12px'
      ].join(';');

      const linkedDinner = $('#linked-dinner-box');
      if (linkedDinner && linkedDinner.parentNode) {
        linkedDinner.parentNode.insertBefore(lunchBox, linkedDinner);
      } else {
        const commuteCard = $('#commute-toggle-card');
        if (commuteCard && commuteCard.parentNode) {
          commuteCard.parentNode.insertBefore(lunchBox, commuteCard.nextSibling);
        }
      }
    }

    // 3. 「食材・設定」タブ：自転車通勤設定
    if (!$('#commute-settings-box')) {
      const dinnerRatioEl = $('#prof-dinner-ratio');
      const targetAnchor = dinnerRatioEl ? dinnerRatioEl.closest('.card, .settings-card, section, div') : null;
      const box = document.createElement('div');
      box.id = 'commute-settings-box';
      box.style.cssText = [
        'background:#f8fafc',
        'border:1px solid #e2e8f0',
        'border-radius:12px',
        'padding:12px',
        'margin-top:12px'
      ].join(';');

      box.innerHTML = `
        <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:4px;">🚲 クロスバイク通勤の消費カロリー設定</div>
        <div style="font-size:11px;color:#64748b;line-height:1.45;margin-bottom:10px;">
          「食事管理」タブの☑️チェックと連動し、自転車に乗った日だけ目標カロリーに消費分を自動加算します。（※別加算するため、上の活動レベルは「低い 1.375」が目安です）
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">
          <div>
            <label style="display:block;font-size:11px;font-weight:600;color:#475569;margin-bottom:3px;">片道の距離 (km)</label>
            <input type="number" id="prof-commute-dist" step="0.1" min="0.5" max="100" style="width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;box-sizing:border-box;" />
          </div>
          <div>
            <label style="display:block;font-size:11px;font-weight:600;color:#475569;margin-bottom:3px;">片道の時間 (分)</label>
            <input type="number" id="prof-commute-mins" step="1" min="5" max="300" style="width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;box-sizing:border-box;" />
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:#1e293b;cursor:pointer;margin-bottom:8px;">
          <input type="checkbox" id="prof-commute-auto-weekday" style="width:17px;height:17px;accent-color:#059669;" />
          <span>平日（月〜金）は最初から☑️（往復）を入れる</span>
        </label>
        <div id="commute-calc-preview" style="font-size:12px;color:#065f46;background:#ecfdf5;padding:8px 10px;border-radius:8px;line-height:1.5;"></div>
      `;

      if (targetAnchor && targetAnchor.parentNode) {
        targetAnchor.parentNode.insertBefore(box, targetAnchor.nextSibling);
      } else {
        const apiInput = $('#input-api-key');
        const apiCard = apiInput ? apiInput.closest('.card, .settings-card, section, div') : null;
        if (apiCard && apiCard.parentNode) {
          apiCard.parentNode.insertBefore(box, apiCard);
        }
      }
    }

    // 4. 「食材・設定」タブ：平日昼食（献立表）写真アップロード＆ご飯量設定ボックス
    if (!$('#lunch-schedule-settings-box')) {
      const commuteBox = $('#commute-settings-box');
      const lunchSettings = document.createElement('div');
      lunchSettings.id = 'lunch-schedule-settings-box';
      lunchSettings.style.cssText = [
        'background:#fffbeb',
        'border:1px solid #fde68a',
        'border-radius:12px',
        'padding:12px',
        'margin-top:12px'
      ].join(';');

      lunchSettings.innerHTML = `
        <div style="font-size:14px;font-weight:700;color:#92400e;margin-bottom:4px;">🍱 平日昼食の献立表（写真から自動読込）</div>
        <div style="font-size:11px;color:#78350f;line-height:1.5;margin-bottom:10px;">
          月間の献立表写真をアップロードすると、<strong>平日の昼食（月〜金）だけ</strong>を自動抽出し、おおむねのPFC算出とご飯量（260g→100g）のカロリー調整を行います。
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">
          <button type="button" id="btn-lunch-sheet-camera" style="padding:9px 8px;border:none;border-radius:9px;background:#d97706;color:#fff;font-size:12px;font-weight:700;cursor:pointer;">📷 献立表を撮影</button>
          <button type="button" id="btn-lunch-sheet-album" style="padding:9px 8px;border:1px solid #d97706;border-radius:9px;background:#fff;color:#b45309;font-size:12px;font-weight:700;cursor:pointer;">🖼️ 写真を選ぶ</button>
          <input type="file" id="input-lunch-sheet-camera" accept="image/*" capture="environment" style="display:none;" />
          <input type="file" id="input-lunch-sheet-album" accept="image/*" style="display:none;" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
          <div>
            <label style="display:block;font-size:11px;font-weight:600;color:#78350f;margin-bottom:3px;">献立表のご飯想定 (g)</label>
            <input type="number" id="prof-lunch-sheet-rice" step="10" min="50" max="500" style="width:100%;padding:8px;border:1px solid #fcd34d;border-radius:8px;font-size:14px;background:#fff;box-sizing:border-box;" />
          </div>
          <div>
            <label style="display:block;font-size:11px;font-weight:600;color:#78350f;margin-bottom:3px;">実際に食べるご飯 (g)</label>
            <input type="number" id="prof-lunch-eat-rice" step="10" min="0" max="500" style="width:100%;padding:8px;border:1px solid #fcd34d;border-radius:8px;font-size:14px;background:#fff;box-sizing:border-box;" />
          </div>
        </div>
        <div id="lunch-rice-preview" style="font-size:11px;color:#78350f;background:#fef3c7;padding:8px 10px;border-radius:8px;line-height:1.5;margin-bottom:8px;"></div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <button type="button" id="btn-toggle-lunch-list" style="background:none;border:none;padding:4px 0;font-size:12px;font-weight:700;color:#b45309;cursor:pointer;">📋 登録済みの平日昼食（0件）▾</button>
          <button type="button" id="btn-clear-lunch-schedule" style="background:none;border:1px solid #f59e0b;border-radius:6px;padding:3px 8px;font-size:11px;color:#b45309;cursor:pointer;">全削除</button>
        </div>
        <div id="registered-lunch-list" class="hidden" style="margin-top:8px;max-height:240px;overflow-y:auto;"></div>
      `;

      if (commuteBox && commuteBox.parentNode) {
        commuteBox.parentNode.insertBefore(lunchSettings, commuteBox.nextSibling);
      }
    }

    // 5. 献立表の抽出確認モーダル
    if (!$('#modal-lunch-schedule')) {
      const modal = document.createElement('div');
      modal.id = 'modal-lunch-schedule';
      modal.className = 'modal-backdrop hidden';
      modal.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.55);z-index:1200;display:flex;align-items:flex-end;justify-content:center;padding:10px;';
      modal.innerHTML = `
        <div style="background:#fff;width:100%;max-width:520px;max-height:88vh;border-radius:18px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 45px rgba(0,0,0,0.22);">
          <div style="padding:14px 16px;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;">
            <div>
              <div style="font-size:15px;font-weight:800;color:#0f172a;">🍱 平日昼食の読込結果を確認</div>
              <div style="font-size:11px;color:#64748b;margin-top:2px;">土日を除外し、ご飯量調整後のカロリー＆PFCを算出しています</div>
            </div>
            <button type="button" data-close="modal-lunch-schedule" style="border:none;background:#f1f5f9;width:30px;height:30px;border-radius:999px;font-size:15px;cursor:pointer;">✕</button>
          </div>
          <div style="padding:10px 16px;background:#fffbeb;border-bottom:1px solid #fde68a;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <label style="font-size:12px;font-weight:700;color:#92400e;">対象年月:</label>
            <input type="number" id="lunch-import-year" min="2024" max="2035" style="width:74px;padding:5px 7px;border:1px solid #fcd34d;border-radius:7px;font-size:13px;" />
            <span style="font-size:12px;color:#78350f;">年</span>
            <input type="number" id="lunch-import-month" min="1" max="12" style="width:56px;padding:5px 7px;border:1px solid #fcd34d;border-radius:7px;font-size:13px;" />
            <span style="font-size:12px;color:#78350f;">月</span>
            <span id="lunch-import-rice-badge" style="margin-left:auto;font-size:11px;font-weight:700;color:#065f46;background:#d1fae5;padding:3px 8px;border-radius:999px;">ご飯 260g→100g</span>
          </div>
          <div id="lunch-extracted-list" style="padding:12px 14px;overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:8px;"></div>
          <div style="padding:12px 16px;border-top:1px solid #e2e8f0;display:flex;gap:8px;background:#fff;">
            <button type="button" data-close="modal-lunch-schedule" style="flex:1;padding:11px;border:1px solid #cbd5e1;border-radius:10px;background:#fff;color:#475569;font-size:13px;font-weight:700;cursor:pointer;">キャンセル</button>
            <button type="button" id="btn-confirm-lunch-schedule" style="flex:2;padding:11px;border:none;border-radius:10px;background:#059669;color:#fff;font-size:13px;font-weight:700;cursor:pointer;">平日の昼食に反映する</button>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
    }

    // 6. 単日の平日昼食を手動微調整するモーダル
    if (!$('#modal-edit-lunch')) {
      const editModal = document.createElement('div');
      editModal.id = 'modal-edit-lunch';
      editModal.className = 'modal-backdrop hidden';
      editModal.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.55);z-index:1200;display:flex;align-items:center;justify-content:center;padding:14px;';
      editModal.innerHTML = `
        <div style="background:#fff;width:100%;max-width:420px;border-radius:16px;padding:16px;box-shadow:0 20px 45px rgba(0,0,0,0.22);">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
            <div id="edit-lunch-title" style="font-size:15px;font-weight:800;color:#0f172a;">🍱 昼食メニューを編集</div>
            <button type="button" data-close="modal-edit-lunch" style="border:none;background:#f1f5f9;width:28px;height:28px;border-radius:999px;font-size:14px;cursor:pointer;">✕</button>
          </div>
          <input type="hidden" id="edit-lunch-date" />
          <div style="margin-bottom:8px;">
            <label style="display:block;font-size:11px;font-weight:700;color:#475569;margin-bottom:3px;">メニュー名</label>
            <input type="text" id="edit-lunch-name" style="width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;box-sizing:border-box;" />
          </div>
          <div style="margin-bottom:8px;">
            <label style="display:block;font-size:11px;font-weight:700;color:#475569;margin-bottom:3px;">ご飯の調整区分</label>
            <select id="edit-lunch-ricetype" style="width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;background:#fff;">
              <option value="normal">通常ご飯（表260g→実食100gで減算）</option>
              <option value="half">半ライス（表130g→実食100gで減算）</option>
              <option value="no_rice">ご飯なし（表260g→0gで減算）</option>
              <option value="as_is">表通り食べる（減算なし）</option>
              <option value="none">パン・弁当など（減算なし）</option>
            </select>
          </div>
          <div style="font-size:11px;color:#64748b;margin-bottom:6px;">※下は<strong>献立表ベース（ご飯調整前）</strong>の数値です。保存時にご飯量で自動再計算されます。</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px;">
            <div>
              <label style="display:block;font-size:11px;font-weight:700;color:#475569;margin-bottom:2px;">表カロリー (kcal)</label>
              <input type="number" id="edit-lunch-basecal" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;box-sizing:border-box;" />
            </div>
            <div>
              <label style="display:block;font-size:11px;font-weight:700;color:#475569;margin-bottom:2px;">表 P タンパク質 (g)</label>
              <input type="number" step="0.1" id="edit-lunch-basep" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;box-sizing:border-box;" />
            </div>
            <div>
              <label style="display:block;font-size:11px;font-weight:700;color:#475569;margin-bottom:2px;">表 F 脂質 (g)</label>
              <input type="number" step="0.1" id="edit-lunch-basef" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;box-sizing:border-box;" />
            </div>
            <div>
              <label style="display:block;font-size:11px;font-weight:700;color:#475569;margin-bottom:2px;">表 C 炭水化物 (g)</label>
              <input type="number" step="0.1" id="edit-lunch-basec" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;box-sizing:border-box;" />
            </div>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" id="btn-delete-edit-lunch" style="padding:10px 12px;border:1px solid #fca5a5;border-radius:9px;background:#fef2f2;color:#b91c1c;font-size:12px;font-weight:700;cursor:pointer;">削除</button>
            <button type="button" id="btn-save-edit-lunch" style="flex:1;padding:10px;border:none;border-radius:9px;background:#059669;color:#fff;font-size:13px;font-weight:700;cursor:pointer;">保存する</button>
          </div>
        </div>
      `;
      document.body.appendChild(editModal);
    }
  }

  // ================= 画像リサイズ =================
  function resizeImageFile(file, maxEdge = 1024, quality = 0.78) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => {
        const img = new Image();
        img.onerror = reject;
        img.onload = () => {
          let { width, height } = img;
          if (width > maxEdge || height > maxEdge) {
            const ratio = Math.min(maxEdge / width, maxEdge / height);
            width = Math.round(width * ratio);
            height = Math.round(height * ratio);
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // ================= Gemini API 通信（無料枠対応・429自動回避・Flash優先） =================
  function getApiKey() {
    return (localStorage.getItem(API_KEY_STORAGE) || '').trim();
  }

  function isDeprecatedOrProModel(id) {
    return (
      /^gemini-(1\.0|1\.5|2\.0|2\.5-flash$)/i.test(id) ||
      /pro/i.test(id) ||
      /embedding|aqa|imagen|veo|tts|audio|robotics|computer-use|deep-research|gemma|bisect/i.test(id)
    );
  }

  function scoreGeminiModel(modelId) {
    const verMatch = modelId.match(/^gemini-(\d+(?:\.\d+)?)/);
    const ver = verMatch ? parseFloat(verMatch[1]) : 0;
    const isLatestAlias = modelId === 'gemini-flash-latest' ? 1 : 0;
    const isFlash = /flash/i.test(modelId) ? 1 : 0;
    const isStable = /preview|exp/i.test(modelId) ? 0 : 1;
    return [isLatestAlias, isFlash, isStable, ver];
  }

  async function discoverAvailableFlashModels(apiKey) {
    try {
      const listUrl = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(listUrl);
      if (!res.ok) return [];
      const data = await res.json();
      const models = Array.isArray(data.models) ? data.models : [];

      return models
        .filter(m =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent')
        )
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .filter(id => id.startsWith('gemini-') && /flash/i.test(id) && !isDeprecatedOrProModel(id))
        .sort((a, b) => {
          const sa = scoreGeminiModel(a);
          const sb = scoreGeminiModel(b);
          for (let i = 0; i < sa.length; i++) {
            if (sb[i] !== sa[i]) return sb[i] - sa[i];
          }
          return b.localeCompare(a);
        })
        .slice(0, 4);
    } catch {
      return [];
    }
  }

  function extractJsonObject(rawText) {
    const stripped = String(rawText || '')
      .replace(/```json\s*/gi, '')
      .replace(/```/g, '')
      .trim();
    const firstBrace = stripped.indexOf('{');
    const lastBrace = stripped.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
      throw new Error('AI応答の形式を解析できませんでした');
    }
    const jsonSlice = stripped
      .slice(firstBrace, lastBrace + 1)
      .replace(/:\s*(\d{1,3}),(\d{3})(?=\s*[,}\]])/g, ': $1$2')
      .replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(jsonSlice);
  }

  function parseNutritionResponse(rawText) {
    const text = String(rawText || '').trim();

    try {
      const obj = extractJsonObject(text);
      const cal = Number(String(obj.calories ?? '').replace(/,/g, ''));
      if (!Number.isNaN(cal) && cal > 0) {
        return {
          name: obj.name || '',
          calories: Math.round(cal),
          p: Number(String(obj.p ?? 0).replace(/,/g, '')) || 0,
          f: Number(String(obj.f ?? 0).replace(/,/g, '')) || 0,
          c: Number(String(obj.c ?? 0).replace(/,/g, '')) || 0,
          note: obj.note || '',
          breakdown: Array.isArray(obj.breakdown) ? obj.breakdown : []
        };
      }
    } catch {
      // 行ベース抽出へ進む
    }

    const grabNum = (patterns) => {
      for (const re of patterns) {
        const m = text.match(re);
        if (m && m[1]) {
          const val = parseFloat(m[1].replace(/,/g, ''));
          if (!Number.isNaN(val)) return val;
        }
      }
      return null;
    };

    const calories = grabNum([
      /CALORIES\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)/i,
      /(?:総?カロリー|エネルギー)\s*[:：]?\s*約?\s*([\d,]+(?:\.\d+)?)\s*(?:kcal|キロカロリー)?/i,
      /約?\s*([\d,]{2,5})\s*kcal/i
    ]);

    if (calories === null || calories <= 0) {
      throw new Error('AIの回答からカロリー数値を読み取れませんでした');
    }

    const p = grabNum([
      /PROTEIN\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)/i,
      /(?:タンパク質|たんぱく質|P)\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)\s*g?/i
    ]) ?? 0;

    const f = grabNum([
      /FAT\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)/i,
      /(?:脂質|F)\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)\s*g?/i
    ]) ?? 0;

    const c = grabNum([
      /CARBS?\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)/i,
      /(?:炭水化物|糖質|C)\s*[:：]\s*約?\s*([\d,]+(?:\.\d+)?)\s*g?/i
    ]) ?? 0;

    const nameMatch = text.match(/NAME\s*[:：]\s*(.+)/i) || text.match(/料理名\s*[:：]\s*(.+)/);
    const noteMatch = text.match(/NOTE\s*[:：]\s*(.+)/i) || text.match(/(?:メモ|目安|根拠)\s*[:：]\s*(.+)/);

    const breakdown = [];
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const bm = line.match(/^[-・*]\s*([^|｜:：]+?)\s*[|｜:：]\s*(?:約?\s*(\d+)\s*g\s*[|｜:：]\s*)?約?\s*([\d,]+)\s*kcal/i);
      if (bm) {
        breakdown.push({
          item: bm[1].trim(),
          grams: bm[2] ? parseInt(bm[2], 10) : 0,
          calories: parseInt(bm[3].replace(/,/g, ''), 10) || 0
        });
      }
    }

    return {
      name: nameMatch ? nameMatch[1].trim() : '',
      calories: Math.round(calories),
      p: Math.round(p * 10) / 10,
      f: Math.round(f * 10) / 10,
      c: Math.round(c * 10) / 10,
      note: noteMatch ? noteMatch[1].trim() : '',
      breakdown
    };
  }

  async function requestGenerateContent(apiKey, modelId, parts, useSearch = false, wantJson = false, maxTokens = 4096) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: maxTokens
      }
    };
    if (useSearch) {
      body.tools = [{ google_search: {} }];
    } else if (wantJson) {
      body.generationConfig.responseMimeType = 'application/json';
    }
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }

  function formatApiErrorMessage(status, errText) {
    if (status === 429) {
      return '無料枠の利用上限（429）に達しました。1分ほど待ってからもう一度お試しください。';
    }
    if (status === 401 || status === 403) {
      return 'APIキーの認証エラーです。「食材・設定」タブで正しいGemini APIキーを確認してください。';
    }
    return `APIエラー (${status}): ${errText.slice(0, 100)}`;
  }

  async function callGemini(promptText, base64DataUrl = null, options = {}) {
    const apiKey = getApiKey();
    if (!apiKey) return null;

    const useSearch = !!options.useSearch;
    const parserMode = options.parser || 'json';
    const maxTokens = options.maxOutputTokens || 4096;
    const parts = [{ text: promptText }];
    if (base64DataUrl) {
      const base64 = base64DataUrl.split(',')[1];
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: base64 } });
    }

    const cachedModel = (localStorage.getItem(MODEL_CACHE_STORAGE) || '').trim();
    const candidates = [];
    if (cachedModel && !isDeprecatedOrProModel(cachedModel)) {
      candidates.push(cachedModel);
    }
    FALLBACK_MODELS.forEach(m => {
      if (!candidates.includes(m)) candidates.push(m);
    });

    let firstMeaningfulError = null;
    let triedDiscovery = false;

    while (candidates.length > 0) {
      const modelId = candidates.shift();
      let res = await requestGenerateContent(apiKey, modelId, parts, useSearch, parserMode === 'json', maxTokens);
      let usedSearchActually = useSearch;

      if (!res.ok && useSearch && (res.status === 429 || res.status === 400)) {
        res = await requestGenerateContent(apiKey, modelId, parts, false, parserMode === 'json', maxTokens);
        usedSearchActually = false;
      }

      if (res.ok) {
        const data = await res.json();
        const resParts = data?.candidates?.[0]?.content?.parts || [];
        const textParts = resParts
          .filter(p => !p.thought && typeof p.text === 'string')
          .map(p => p.text);
        const rawText = (textParts.length ? textParts.join('\n') : (resParts[0]?.text || '')).trim();

        try {
          const parsed = parserMode === 'nutrition'
            ? parseNutritionResponse(rawText)
            : extractJsonObject(rawText);

          const groundingChunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
          parsed._grounded = usedSearchActually && groundingChunks.length > 0;
          parsed._model = modelId;
          if (cachedModel !== modelId) {
            localStorage.setItem(MODEL_CACHE_STORAGE, modelId);
          }
          return parsed;
        } catch (parseErr) {
          if (!firstMeaningfulError) firstMeaningfulError = parseErr;
          continue;
        }
      }

      const errText = await res.text();
      if (!firstMeaningfulError) {
        firstMeaningfulError = new Error(formatApiErrorMessage(res.status, errText));
      }

      if (res.status === 401 || res.status === 403) {
        throw firstMeaningfulError;
      }

      if (res.status === 404 || res.status === 429 || res.status === 400) {
        localStorage.removeItem(MODEL_CACHE_STORAGE);
        if (!triedDiscovery && candidates.length === 0) {
          triedDiscovery = true;
          const discovered = await discoverAvailableFlashModels(apiKey);
          discovered.forEach(m => {
            if (m !== modelId && !candidates.includes(m)) candidates.push(m);
          });
        }
        continue;
      }

      if (candidates.length === 0) {
        throw firstMeaningfulError;
      }
    }

    throw firstMeaningfulError || new Error('利用可能なGeminiモデルが見つかりませんでした');
  }

  // ================= AI 機能 =================

  // 0. 月間献立表の写真から「平日の昼食」のみ一括抽出＆PFC算出
  async function analyzeLunchSchedulePhoto(file) {
    setLoading(true, '献立表から平日の昼食とPFCを読み取り中（10〜20秒）...');
    try {
      // 小さな漢字とkcal数値を読み取れるよう高解像度(2048px)で送信
      const aiDataUrl = await resizeImageFile(file, 2048, 0.88);
      const { sheetGrams } = getRiceConfig();
      const now = new Date();

      const prompt = `添付された画像は食堂・給食等の月間「献立表」です。
この表から【平日（月曜〜金曜）の「昼食」欄だけ】をすべて正確に読み取ってください。

【重要ルール】
1. 対象は「昼食」列のみ。「朝食」「夕食」は無視すること。
2. 平日（月・火・水・木・金）のみ抽出すること。土・日（ピンク色等の休日の行）は除外すること。表が左右2列（例：左が1〜15日、右が16〜31日）に分かれている場合は、両側の平日を漏れなく読み取ること。
3. 各日の「昼食」の横（または右端・左端）に印字されている kcal 数値を読み取って sheetCal に入れること。文字が小さくて読めない場合のみ、メニュー内容（ご飯は約${sheetGrams}g想定）から妥当な総カロリーを推定すること。
4. riceType の判定基準：
   - "normal"：メニューに「ご飯」と記載があるもの、または「カレー」「丼（牛すき丼・ねぎとろ丼・うな丼等）」「チキンライス」「チャーハン」など白米約${sheetGrams}g分が含まれるもの
   - "half"：メニューに「ご飯（半）」と記載があるもの（例：ちゃんぽん＋ご飯（半）、台湾まぜそば＋ご飯（半）など）
   - "none"：メニューが「パン」「弁当」など、自分でご飯をよそう形式ではないもの
5. 各メニューの【献立表通り（ご飯調整前・sheetCal全体）】のおおむねのPFCバランス（p: タンパク質g、f: 脂質g、c: 炭水化物g）を管理栄養士として算出すること。4*p + 9*f + 4*c が sheetCal と概ね一致するように整合させること（例：通常ご飯${sheetGrams}g分だけで約${Math.round(sheetGrams * 1.56)}kcal、C約${(sheetGrams * 0.371).toFixed(0)}gが含まれる）。
6. 表の上部タイトルから対象月（month: 1〜12の整数）を読み取ること。

以下のJSON形式のみで返答してください（説明文は不要）:
{
  "month": 12,
  "lunches": [
    {
      "day": 1,
      "name": "主菜・副菜・汁物などのメニュー名（ご飯は省略可・簡潔に「・」区切り）",
      "riceType": "normal",
      "sheetCal": 910,
      "p": 32.0,
      "f": 28.0,
      "c": 130.0
    }
  ]
}`;

      let res = await callGemini(prompt, aiDataUrl, { useSearch: false, parser: 'json', maxOutputTokens: 8192 });
      if (!res || !Array.isArray(res.lunches)) {
        // APIキー未設定時のデモデータ
        res = {
          month: now.getMonth() + 1,
          lunches: [
            { day: 1, name: '鶏唐揚げの甘酢たれ焼・豚ときくらげの炒め物・味噌汁（麩）', riceType: 'normal', sheetCal: 920, p: 34.0, f: 30.0, c: 126.0 },
            { day: 2, name: '鮭粕漬焼・厚揚と青菜のお浸し・かき卵汁・漬物', riceType: 'normal', sheetCal: 840, p: 36.0, f: 22.0, c: 122.0 },
            { day: 3, name: 'ちゃんぽん・春巻・ご飯（半）', riceType: 'half', sheetCal: 960, p: 30.0, f: 32.0, c: 135.0 },
            { day: 4, name: 'チキンカレー・たこときのこのマリネ・福神漬・ドリンク', riceType: 'normal', sheetCal: 940, p: 28.0, f: 27.0, c: 142.0 }
          ]
        };
        showToast('APIキー未設定のためデモ献立を表示しました');
      }

      const detectedMonth = Math.max(1, Math.min(12, parseInt(res.month, 10) || (now.getMonth() + 1)));
      const year = now.getFullYear();

      pendingLunchSchedule = {
        year,
        month: detectedMonth,
        items: res.lunches
          .map(item => ({
            day: parseInt(item.day, 10) || 1,
            name: String(item.name || '').trim(),
            riceType: ['normal', 'half', 'none', 'no_rice', 'as_is'].includes(item.riceType) ? item.riceType : 'normal',
            baseCal: Math.max(100, Math.round(Number(item.sheetCal) || 850)),
            baseP: Math.max(0, +(Number(item.p) || 28).toFixed(1)),
            baseF: Math.max(0, +(Number(item.f) || 24).toFixed(1)),
            baseC: Math.max(0, +(Number(item.c) || 120).toFixed(1)),
            checked: true
          }))
          .filter(it => it.name && it.day >= 1 && it.day <= 31)
          .sort((a, b) => a.day - b.day)
      };

      renderLunchScheduleConfirmModal();
      openModal('modal-lunch-schedule');
    } catch (err) {
      showToast('献立表の読込に失敗しました: ' + err.message);
    } finally {
      setLoading(false);
    }
  }

  // 1. 料理写真からカロリー・PFCを算出
  async function analyzeMealPhoto(file) {
    setLoading(true, '写真を解析し、食材・メニューからカロリー計算中...');
    try {
      const aiDataUrl = await resizeImageFile(file, 1024, 0.78);
      const thumbDataUrl = await resizeImageFile(file, 240, 0.55);

      const prompt = `添付された料理写真からメニュー名と大まかな栄養価を算出してください。
${NUTRITION_SYSTEM_RULE}

必ず以下の書式で出力してください（余計な挨拶は不要）:
NAME: 料理名
CALORIES: 数値(整数)
PROTEIN: 数値(小数1桁)
FAT: 数値(小数1桁)
CARBS: 数値(小数1桁)
NOTE: 写真から読み取った量や栄養バランスの一言コメント
BREAKDOWN:
- 食材名 | 120g | 230kcal
- 食材名 | 150g | 240kcal`;

      let result = await callGemini(prompt, aiDataUrl, { useSearch: true, parser: 'nutrition' });
      if (!result) {
        result = {
          name: '鶏の照り焼き定食（デモ解析）',
          calories: 642,
          p: 38.4,
          f: 18.2,
          c: 76.5,
          note: '※APIキー未設定のためデモ結果です。「食材・設定」タブにGemini APIキーを登録すると実写真の解析が行われます。',
          breakdown: [
            { item: '鶏もも肉（皮つき）', grams: 120, calories: 228 },
            { item: '精白米（めし）', grams: 160, calories: 250 },
            { item: '照り焼き調味料（醤油・みりん・砂糖）', grams: 25, calories: 52 },
            { item: '味噌汁（豆腐・わかめ）', grams: 150, calories: 58 },
            { item: 'サラダ油（調理用）', grams: 6, calories: 54 }
          ]
        };
      }

      const groundedTag = result._grounded ? '（Web検索参照）' : '';
      openMealModal({
        title: '📷 写真のカロリー算出結果',
        name: result.name || '',
        calories: Math.round(result.calories || 0),
        p: Number(result.p || 0),
        f: Number(result.f || 0),
        c: Number(result.c || 0),
        note: (result.note || '栄養成分データに基づき算出しました。') + groundedTag,
        breakdown: Array.isArray(result.breakdown) ? result.breakdown : [],
        photo: thumbDataUrl,
        timing: guessTimingByClock()
      });
    } catch (err) {
      showToast('写真解析に失敗しました: ' + err.message);
    } finally {
      setLoading(false);
    }
  }

  // 2. テキスト料理名からAI推定で大まかなカロリー・PFCを算出
  async function estimateNutritionFromText(dishName) {
    if (!dishName.trim()) {
      showToast('先に料理名・食べたものを入力してください');
      return null;
    }
    setLoading(true, `「${dishName.trim()}」のカロリーをAI計算中...`);
    try {
      const prompt = `以下の食事・メニューについて、公式栄養成分や一般的な1人前の栄養価をもとに、大まかで実用的なカロリー(kcal)とPFC(g)を算出してください。

対象メニュー・食事: 「${dishName.trim()}」
${NUTRITION_SYSTEM_RULE}

必ず以下の書式で出力してください（余計な挨拶は不要）:
CALORIES: 数値(整数)
PROTEIN: 数値(小数1桁)
FAT: 数値(小数1桁)
CARBS: 数値(小数1桁)
NOTE: 想定した1人前の量・サイズ感・目安レンジの簡潔な説明（例：標準サイズ・麺300g・全マシ想定でおよそ1,600〜1,800kcalの目安）
BREAKDOWN:
- 食材・構成パーツ名 | 300g | 1050kcal
- 食材・構成パーツ名 | 120g | 320kcal`;

      let res = await callGemini(prompt, null, { useSearch: true, parser: 'nutrition' });
      if (!res) {
        res = {
          calories: 560,
          p: 28.5,
          f: 16.0,
          c: 72.0,
          note: '※APIキー未設定のためデモ値です。「食材・設定」タブでAPIキーを保存するとAI計算に切り替わります。',
          breakdown: [
            { item: '主菜（肉・魚 推定120g）', grams: 120, calories: 230 },
            { item: '主食（ご飯・麺 推定150g）', grams: 150, calories: 240 },
            { item: '野菜・調理油・調味料', grams: 80, calories: 90 }
          ]
        };
        showToast('デモ計算を反映しました（APIキー設定でAI計算）');
      }
      return res;
    } catch (err) {
      showToast(err.message);
      return { _error: err.message };
    } finally {
      setLoading(false);
    }
  }

  // 3. レシート・購入食材写真から食品抽出
  async function analyzeReceiptPhoto(file) {
    setLoading(true, 'レシート/食材写真から食品を抽出中...');
    try {
      const aiDataUrl = await resizeImageFile(file, 1024, 0.78);
      const prompt = `添付されたレシートまたは購入した食材の写真から、料理に使える「食品・食材」だけを抽出してください。
レジ袋、消費税、割引、日用品、店舗名などは除外してください。
以下のJSON形式のみで返答してください:
{
  "items": [
    { "name": "食材名（例：鶏むね肉）", "amount": "分量目安（例：300g / 1パック）", "category": "肉・魚|野菜・きのこ|卵・乳・大豆|主食・麺|調味料・他" }
  ]
}`;
      let res = await callGemini(prompt, aiDataUrl, { useSearch: false, parser: 'json' });
      if (!res || !Array.isArray(res.items)) {
        res = {
          items: [
            { name: '鶏むね肉', amount: '350g', category: '肉・魚' },
            { name: '塩鮭切り身', amount: '2切れ', category: '肉・魚' },
            { name: '豚ロース薄切り', amount: '250g', category: '肉・魚' },
            { name: 'ブロッコリー', amount: '1株', category: '野菜・きのこ' },
            { name: 'キャベツ', amount: '1/2玉', category: '野菜・きのこ' },
            { name: 'しめじ', amount: '1パック', category: '野菜・きのこ' },
            { name: '絹ごし豆腐', amount: '1丁', category: '卵・乳・大豆' }
          ]
        };
        showToast('APIキー未設定のためデモ食材を抽出しました');
      }
      pendingReceiptItems = res.items;
      renderReceiptConfirmModal();
      openModal('modal-receipt');
    } catch (err) {
      showToast('食材抽出に失敗しました: ' + err.message);
    } finally {
      setLoading(false);
    }
  }

  // 4. 手持ち食材から指定曜日の夕食献立を作成
  async function generateDinnersWithAI(targetDays, preference = '') {
    if (targetDays.length === 0) {
      showToast('作成する曜日を1つ以上選んでください');
      return;
    }
    const { dinnerGuide } = calcMetrics();
    const activePantry = state.pantry.filter(i => !i.used).map(i => `${i.name}(${i.amount || '適量'})`);

    setLoading(true, `${targetDays.length}日分の夕食献立をAIで作成中...`);
    try {
      const dayLabels = targetDays.map(k => WEEKDAYS.find(w => w.key === k).full).join('、');
      const prompt = `あなたは管理栄養士です。以下の条件で1週間分の夕食献立を作成してください。
- 作成対象の曜日キー: ${JSON.stringify(targetDays)}（${dayLabels}）
- 優先して使う手持ち食材: ${activePantry.length ? activePantry.join('、') : '指定なし（スーパーで買いやすい定番食材）'}
- 1食あたりの目安カロリー: 約 ${dinnerGuide} kcal（±100kcal以内）
- ユーザーの希望条件: ${preference || '栄養バランス重視、家庭で作りやすいメニュー'}
${NUTRITION_SYSTEM_RULE}

以下のJSON形式のみで返答してください:
{
  "menus": {
    "mon": {
      "name": "主菜・副菜・主食を含む献立名",
      "ingredients": "主な使用食材とグラム数（例：鶏むね肉150g、ブロッコリー80g、ご飯150g）",
      "calories": 数値,
      "p": 数値,
      "f": 数値,
      "c": 数値,
      "breakdown": [
        { "item": "食材名", "grams": 数値, "calories": 数値 }
      ]
    }
  }
}
※menusのキーには指定された対象曜日キーのみを含めてください。`;

      let res = await callGemini(prompt, null, { useSearch: false, parser: 'json' });
      if (!res || !res.menus) {
        const scale = dinnerGuide / 700;
        const pool = [
          {
            name: '鶏むね肉のネギ塩焼き・ブロッコリーお浸し・ご飯',
            ingredients: `鶏むね肉 ${Math.round(140 * scale)}g、ブロッコリー 80g、長ねぎ 30g、ご飯 ${Math.round(150 * scale)}g`,
            calories: Math.round(670 * scale), p: +(42 * scale).toFixed(1), f: +(14 * scale).toFixed(1), c: +(88 * scale).toFixed(1),
            breakdown: [
              { item: '鶏むね肉（皮なし）', grams: Math.round(140 * scale), calories: Math.round(151 * scale) },
              { item: '精白米（めし）', grams: Math.round(150 * scale), calories: Math.round(234 * scale) },
              { item: 'ごま油・調味料・野菜', grams: 120, calories: Math.round(285 * scale) }
            ]
          },
          {
            name: '塩鮭のホイル焼き・しめじと豆腐の味噌汁・ご飯',
            ingredients: `銀鮭 ${Math.round(100 * scale)}g、しめじ 60g、豆腐 100g、ご飯 ${Math.round(150 * scale)}g`,
            calories: Math.round(690 * scale), p: +(36 * scale).toFixed(1), f: +(20 * scale).toFixed(1), c: +(86 * scale).toFixed(1),
            breakdown: [
              { item: '銀鮭切り身', grams: Math.round(100 * scale), calories: Math.round(190 * scale) },
              { item: '精白米（めし）', grams: Math.round(150 * scale), calories: Math.round(234 * scale) },
              { item: '豆腐・しめじ・味噌・バター', grams: 180, calories: Math.round(266 * scale) }
            ]
          },
          {
            name: '豚ロースの生姜焼き・キャベツ千切り・ご飯',
            ingredients: `豚ロース ${Math.round(110 * scale)}g、キャベツ 100g、玉ねぎ 50g、ご飯 ${Math.round(150 * scale)}g`,
            calories: Math.round(720 * scale), p: +(32 * scale).toFixed(1), f: +(24 * scale).toFixed(1), c: +(90 * scale).toFixed(1),
            breakdown: [
              { item: '豚ロース薄切り', grams: Math.round(110 * scale), calories: Math.round(272 * scale) },
              { item: '精白米（めし）', grams: Math.round(150 * scale), calories: Math.round(234 * scale) },
              { item: 'キャベツ・玉ねぎ・生姜焼きタレ・油', grams: 180, calories: Math.round(214 * scale) }
            ]
          },
          {
            name: 'サバの味噌煮・ほうれん草胡麻和え・ご飯',
            ingredients: `さば切り身 ${Math.round(100 * scale)}g、ほうれん草 80g、ご飯 ${Math.round(150 * scale)}g`,
            calories: Math.round(710 * scale), p: +(34 * scale).toFixed(1), f: +(25 * scale).toFixed(1), c: +(84 * scale).toFixed(1),
            breakdown: [
              { item: 'まさば切り身', grams: Math.round(100 * scale), calories: Math.round(211 * scale) },
              { item: '精白米（めし）', grams: Math.round(150 * scale), calories: Math.round(234 * scale) },
              { item: '味噌煮調味料・ほうれん草胡麻和え', grams: 120, calories: Math.round(265 * scale) }
            ]
          },
          {
            name: '鶏つくねとたっぷり野菜の鍋・雑穀ご飯',
            ingredients: `鶏ひき肉 ${Math.round(120 * scale)}g、白菜 120g、豆腐 100g、雑穀ご飯 ${Math.round(140 * scale)}g`,
            calories: Math.round(660 * scale), p: +(38 * scale).toFixed(1), f: +(16 * scale).toFixed(1), c: +(85 * scale).toFixed(1),
            breakdown: [
              { item: '鶏ひき肉（むね）', grams: Math.round(120 * scale), calories: Math.round(180 * scale) },
              { item: '雑穀ご飯', grams: Math.round(140 * scale), calories: Math.round(220 * scale) },
              { item: '豆腐・白菜・しめじ・鍋つゆ', grams: 300, calories: Math.round(260 * scale) }
            ]
          }
        ];
        res = { menus: {} };
        targetDays.forEach((dayKey, i) => {
          res.menus[dayKey] = pool[(i + Math.floor(Math.random() * pool.length)) % pool.length];
        });
        showToast('デモ献立を作成しました（APIキー設定で実AI生成）');
      }

      if (targetDays.length > 1) {
        WEEKDAYS.forEach(w => {
          state.weeklyMenu[w.key].excluded = !targetDays.includes(w.key);
        });
      }

      targetDays.forEach(dayKey => {
        const m = res.menus[dayKey];
        if (m) {
          state.weeklyMenu[dayKey] = {
            name: m.name || '',
            ingredients: m.ingredients || '',
            calories: Math.round(m.calories || 0),
            p: Number(m.p || 0),
            f: Number(m.f || 0),
            c: Number(m.c || 0),
            breakdown: Array.isArray(m.breakdown) ? m.breakdown : [],
            excluded: false
          };
        }
      });

      saveState();
      renderAll();
      closeModal('modal-ai-menu');
      showToast('夕食献立を反映しました');
    } catch (err) {
      showToast('献立作成に失敗しました: ' + err.message);
    } finally {
      setLoading(false);
    }
  }

  function guessTimingByClock() {
    const h = new Date().getHours();
    if (h < 10) return 'breakfast';
    if (h < 15) return 'lunch';
    if (h < 22) return 'dinner';
    return 'snack';
  }

  // ================= レンダリング =================
  function renderAll() {
    ensureDynamicUI();
    renderMealsTab();
    renderMenuTab();
    renderHistoryTab();
    renderSettingsTab();
  }

  // --- タブ1: 食事管理 ---
  function renderMealsTab() {
    const week = getCurrentWeekMap();
    const strip = $('#meal-weekday-strip');
    strip.innerHTML = week.map(w => {
      const hasLog = (state.dailyLogs[w.dateStr] || []).length > 0;
      const isActive = w.dateStr === selectedDateStr;
      return `
        <button type="button" class="day-pill ${isActive ? 'active' : ''} ${hasLog ? 'has-log' : ''}" data-date="${w.dateStr}">
          <span class="day-name">${w.label}</span>
          <span class="day-num">${w.dayNum}</span>
          <span class="day-dot"></span>
        </button>
      `;
    }).join('');

    const dayInfo = findDayInfoByDate(selectedDateStr);
    const logs = state.dailyLogs[selectedDateStr] || [];
    const totals = logs.reduce((acc, m) => ({
      cal: acc.cal + (Number(m.calories) || 0),
      p: acc.p + (Number(m.p) || 0),
      f: acc.f + (Number(m.f) || 0),
      c: acc.c + (Number(m.c) || 0)
    }), { cal: 0, p: 0, f: 0, c: 0 });

    const { baseTarget, commuteCal, target, targetP, targetF, targetC } = calcMetrics(selectedDateStr);
    const remaining = target - totals.cal;
    const pct = target > 0 ? Math.round((totals.cal / target) * 100) : 0;

    $('#selected-date-label').textContent = dayInfo
      ? `${dayInfo.monthDay}（${dayInfo.label}）の摂取カロリー`
      : `${selectedDateStr} の摂取カロリー`;
    $('#eaten-cal').textContent = totals.cal.toLocaleString();
    $('#target-cal-display').textContent = target.toLocaleString();

    const remEl = $('#remaining-cal-badge');
    remEl.textContent = remaining >= 0 ? `残り ${remaining.toLocaleString()} kcal` : `${Math.abs(remaining).toLocaleString()} kcal オーバー`;
    remEl.className = `remaining-badge ${remaining >= 0 ? 'ok' : 'over'}`;

    const circ = 251.33;
    const offset = circ - (circ * Math.min(100, pct)) / 100;
    const ring = $('#ring-progress');
    ring.style.strokeDashoffset = offset;
    ring.classList.toggle('over', remaining < 0);
    $('#ring-percent').textContent = `${pct}%`;

    $('#p-val').textContent = `${totals.p.toFixed(1)} / ${targetP}g`;
    $('#f-val').textContent = `${totals.f.toFixed(1)} / ${targetF}g`;
    $('#c-val').textContent = `${totals.c.toFixed(1)} / ${targetC}g`;
    $('#p-bar').style.width = `${Math.min(100, (totals.p / Math.max(1, targetP)) * 100)}%`;
    $('#f-bar').style.width = `${Math.min(100, (totals.f / Math.max(1, targetF)) * 100)}%`;
    $('#c-bar').style.width = `${Math.min(100, (totals.c / Math.max(1, targetC)) * 100)}%`;

    // 自転車通勤チェックボックスUI
    const commuteMode = getCommuteModeForDate(selectedDateStr);
    const isCommuteOn = commuteMode !== 'none';
    const spec = getCommuteSpec();
    const chkCommute = $('#chk-daily-commute');
    const pillCommute = $('#commute-cal-pill');
    const descCommute = $('#commute-desc-text');
    const tripWrap = $('#commute-trip-toggle');
    const commuteCard = $('#commute-toggle-card');

    if (chkCommute && pillCommute && descCommute && tripWrap && commuteCard) {
      chkCommute.checked = isCommuteOn;
      commuteCard.style.background = isCommuteOn ? '#f0fdf4' : '#f8fafc';
      commuteCard.style.borderColor = isCommuteOn ? '#86efac' : '#e2e8f0';

      if (isCommuteOn) {
        const isRound = commuteMode === 'round';
        const dispDist = isRound ? (spec.distKm * 2).toFixed(1) : spec.distKm.toFixed(1);
        const dispMins = isRound ? spec.mins * 2 : spec.mins;
        pillCommute.textContent = `+${commuteCal.toLocaleString()} kcal`;
        pillCommute.style.background = '#059669';
        descCommute.textContent = `${isRound ? '往復' : '片道'} ${dispDist}km（${dispMins}分・時速${spec.speedKmh}km） / 基本${baseTarget.toLocaleString()}kcalに加算中`;
        descCommute.style.color = '#047857';
      } else {
        pillCommute.textContent = `OFF (+0 kcal)`;
        pillCommute.style.background = '#94a3b8';
        descCommute.textContent = `チェックを入れると往復 +${spec.roundCal.toLocaleString()} kcal（片道 +${spec.onewayCal.toLocaleString()} kcal）を加算`;
        descCommute.style.color = '#64748b';
      }

      tripWrap.style.opacity = isCommuteOn ? '1' : '0.45';
      tripWrap.querySelectorAll('[data-trip]').forEach(btn => {
        const active = (commuteMode === btn.dataset.trip) || (!isCommuteOn && btn.dataset.trip === 'round');
        btn.style.background = active && isCommuteOn ? '#059669' : 'transparent';
        btn.style.color = active && isCommuteOn ? '#ffffff' : '#065f46';
      });
    }

    // 平日昼食（献立表）連動カード
    renderLinkedLunchBox(selectedDateStr, logs);

    // 夕食献立との連動カード
    const linkedBox = $('#linked-dinner-box');
    const menuItem = dayInfo ? state.weeklyMenu[dayInfo.key] : null;
    if (dayInfo && menuItem && menuItem.name && !menuItem.excluded) {
      const isChecked = logs.some(m => m.fromMenuDay === dayInfo.key);
      linkedBox.classList.remove('hidden');
      linkedBox.innerHTML = `
        <span class="linked-badge">📅 ${dayInfo.full}の夕食献立と連動</span>
        <div class="linked-row">
          <button type="button" class="check-btn ${isChecked ? 'checked' : ''}" id="btn-toggle-linked-dinner">✓</button>
          <div class="meal-info">
            <div class="meal-name">${escapeHtml(menuItem.name)}</div>
            <div class="meal-meta">${menuItem.calories} kcal（P:${menuItem.p}g / F:${menuItem.f}g / C:${menuItem.c}g）</div>
          </div>
        </div>
      `;
    } else {
      linkedBox.classList.add('hidden');
      linkedBox.innerHTML = '';
    }

    const secContainer = $('#daily-meal-sections');
    secContainer.innerHTML = TIMINGS.map(t => {
      const items = logs.filter(m => m.timing === t.key);
      const secCal = items.reduce((s, m) => s + (Number(m.calories) || 0), 0);
      const rows = items.length === 0
        ? `<p class="muted-text small">記録なし</p>`
        : items.map(item => {
            const bdText = (item.breakdown && item.breakdown.length)
              ? `<div class="meal-breakdown-mini">内訳目安: ${item.breakdown.map(b => `${escapeHtml(b.item)}${b.grams ? ` ${b.grams}g` : ''}(${b.calories}kcal)`).join(' / ')}</div>`
              : '';
            return `
              <div class="meal-row">
                ${item.photo ? `<img class="meal-thumb" src="${item.photo}" alt="食事写真" />` : ''}
                <div class="meal-info">
                  <div class="meal-name">${escapeHtml(item.name)}</div>
                  <div class="meal-meta">${item.calories} kcal ・ P:${item.p}g F:${item.f}g C:${item.c}g</div>
                  ${bdText}
                </div>
                <button type="button" class="btn-del-mini" data-del-meal="${item.id}" aria-label="削除">✕</button>
              </div>
            `;
          }).join('');
      return `
        <div class="meal-section-card">
          <div class="meal-sec-head">
            <span class="meal-sec-title">${t.label}</span>
            <span class="meal-sec-cal">${secCal} kcal</span>
          </div>
          ${rows}
        </div>
      `;
    }).join('');
  }

  function renderLinkedLunchBox(dateStr, logs) {
    const lunchBox = $('#linked-lunch-box');
    if (!lunchBox) return;

    const isWeekday = isWeekdayDate(dateStr);
    const entry = state.weekdayLunches[dateStr];
    const { sheetGrams, eatGrams } = getRiceConfig();

    if (!isWeekday) {
      lunchBox.classList.add('hidden');
      lunchBox.innerHTML = '';
      return;
    }

    lunchBox.classList.remove('hidden');

    if (!entry) {
      lunchBox.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div>
            <div style="font-size:12px;font-weight:800;color:#92400e;">🍱 平日の昼食（献立表）が未登録</div>
            <div style="font-size:11px;color:#78350f;margin-top:2px;">献立表の写真を読み込むと平日昼食＆ご飯${eatGrams}g換算が自動反映されます</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" id="btn-quick-lunch-album" style="padding:6px 10px;border:none;border-radius:8px;background:#d97706;color:#fff;font-size:11px;font-weight:700;cursor:pointer;">🖼️ 献立表を読込</button>
          </div>
        </div>
      `;
      return;
    }

    const adj = calcAdjustedLunch(entry);
    const isChecked = logs.some(m => m.fromLunchDate === dateStr);
    const diffText = adj.diffCal !== 0
      ? `表 ${adj.baseCal}kcal → ${adj.riceLabel}（${adj.diffCal > 0 ? '+' : ''}${adj.diffCal}kcal）`
      : `献立表 ${adj.baseCal}kcal（${adj.riceLabel}）`;

    const modeButtons = [
      { key: 'normal', label: `🍚${eatGrams}g` },
      { key: 'no_rice', label: '🍚なし' },
      { key: 'as_is', label: `表通り(${sheetGrams}g)` },
      { key: 'none', label: 'パン/麺' }
    ];

    lunchBox.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;flex-wrap:wrap;">
        <span style="display:inline-block;font-size:11px;font-weight:800;color:#92400e;background:#fef3c7;padding:2px 8px;border-radius:999px;">🍱 献立表の昼食（${escapeHtml(adj.riceLabel)}）</span>
        <div style="display:flex;gap:6px;">
          <button type="button" id="btn-edit-today-lunch" style="border:1px solid #f59e0b;background:#fff;color:#b45309;border-radius:6px;padding:2px 7px;font-size:11px;font-weight:700;cursor:pointer;">✏️ 編集</button>
          <button type="button" id="btn-quick-lunch-album" style="border:1px solid #fde68a;background:#fff;color:#92400e;border-radius:6px;padding:2px 7px;font-size:11px;font-weight:600;cursor:pointer;">📋 読込</button>
        </div>
      </div>
      <div class="linked-row">
        <button type="button" class="check-btn ${isChecked ? 'checked' : ''}" id="btn-toggle-linked-lunch" title="昼食を食べた記録に追加">✓</button>
        <div class="meal-info">
          <div class="meal-name">${escapeHtml(entry.name)}</div>
          <div class="meal-meta" style="font-weight:700;color:#92400e;">${adj.calories} kcal（P:${adj.p}g / F:${adj.f}g / C:${adj.c}g）</div>
          <div style="font-size:11px;color:#78350f;margin-top:2px;">
            ${escapeHtml(diffText)} ／ PFC比率 P${adj.pRatio}%・F${adj.fRatio}%・C${adj.cRatio}%
          </div>
        </div>
      </div>
      <div id="lunch-rice-quick-pills" style="display:flex;gap:5px;margin-top:8px;flex-wrap:wrap;">
        ${modeButtons.map(b => {
          const active = adj.riceType === b.key || (adj.riceType === 'half' && b.key === 'normal');
          return `<button type="button" data-lunch-ricetype="${b.key}" style="border:1px solid ${active ? '#d97706' : '#fcd34d'};background:${active ? '#d97706' : '#fff'};color:${active ? '#fff' : '#92400e'};border-radius:999px;padding:3px 9px;font-size:11px;font-weight:700;cursor:pointer;">${b.label}</button>`;
        }).join('')}
      </div>
    `;
  }

  // --- タブ2: 夕食献立 ---
  function renderMenuTab() {
    const activePantryCount = state.pantry.filter(i => !i.used).length;
    $('#pantry-count-pill').textContent = `食材 ${activePantryCount}品`;

    const week = getCurrentWeekMap();
    const list = $('#weekly-menu-list');
    list.innerHTML = week.map(w => {
      const m = state.weeklyMenu[w.key];
      const dayLogs = state.dailyLogs[w.dateStr] || [];
      const isEaten = dayLogs.some(x => x.fromMenuDay === w.key);

      let bodyHtml = '';
      if (m.excluded) {
        bodyHtml = `<p class="muted-text small">この日は夕食作成から除外されています（外食・不要）</p>`;
      } else if (!m.name) {
        bodyHtml = `<p class="muted-text small">未設定（「手持ち食材から作成」または「編集」で設定）</p>`;
      } else {
        const bdMini = (m.breakdown && m.breakdown.length)
          ? `<div class="meal-breakdown-mini">内訳目安: ${m.breakdown.map(b => `${escapeHtml(b.item)}${b.grams ? ` ${b.grams}g` : ''}(${b.calories}kcal)`).join(' / ')}</div>`
          : '';
        bodyHtml = `
          <div class="menu-dish-title">${escapeHtml(m.name)}</div>
          <div class="meal-meta">${m.calories} kcal（P:${m.p}g / F:${m.f}g / C:${m.c}g）</div>
          ${m.ingredients ? `<div class="muted-text small mt-8">食材: ${escapeHtml(m.ingredients)}</div>` : ''}
          ${bdMini}
        `;
      }

      return `
        <div class="menu-day-card ${m.excluded ? 'excluded' : ''}">
          <div class="menu-day-head">
            <div class="day-tag">
              <span>${w.monthDay}（${w.label}）</span>
              ${isEaten ? '<span class="status-pill eaten">✓ 摂取済</span>' : ''}
              ${m.excluded ? '<span class="status-pill excluded">除外</span>' : ''}
            </div>
            ${(!m.excluded && m.name) ? `<button type="button" class="check-btn ${isEaten ? 'checked' : ''}" data-menu-eaten="${w.key}" title="食べたチェック">✓</button>` : ''}
          </div>
          ${bodyHtml}
          <div class="menu-actions">
            <button type="button" class="btn-xs ai" data-menu-regen="${w.key}">✨ AI提案</button>
            <button type="button" class="btn-xs" data-menu-edit="${w.key}">✏️ 編集</button>
            <button type="button" class="btn-xs" data-menu-exclude="${w.key}">${m.excluded ? '除外を解除' : 'この日を除く'}</button>
          </div>
        </div>
      `;
    }).join('');
  }

  // --- タブ3: 推移・履歴 ---
  function renderHistoryTab() {
    const { baseTarget } = calcMetrics();
    const days = [];
    const today = new Date();
    for (let i = historyRange - 1; i >= 0; i--) {
      const dt = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const ds = formatDate(dt);
      const logs = state.dailyLogs[ds] || [];
      const cal = logs.reduce((s, x) => s + (Number(x.calories) || 0), 0);
      const p = logs.reduce((s, x) => s + (Number(x.p) || 0), 0);
      const f = logs.reduce((s, x) => s + (Number(x.f) || 0), 0);
      const c = logs.reduce((s, x) => s + (Number(x.c) || 0), 0);
      const dayMetrics = calcMetrics(ds);
      days.push({
        dateStr: ds,
        label: `${dt.getMonth() + 1}/${dt.getDate()}`,
        cal, p, f, c, logs,
        dayTarget: dayMetrics.target,
        commuteCal: dayMetrics.commuteCal
      });
    }

    const logged = days.filter(d => d.cal > 0);
    const avgCal = logged.length ? Math.round(logged.reduce((s, d) => s + d.cal, 0) / logged.length) : 0;
    const hitCount = logged.filter(d => d.cal <= d.dayTarget * 1.08 && d.cal >= d.dayTarget * 0.75).length;
    const hitRate = logged.length ? Math.round((hitCount / logged.length) * 100) : 0;
    const avgP = logged.length ? (logged.reduce((s, d) => s + d.p, 0) / logged.length).toFixed(1) : 0;
    const avgF = logged.length ? (logged.reduce((s, d) => s + d.f, 0) / logged.length).toFixed(1) : 0;
    const avgC = logged.length ? (logged.reduce((s, d) => s + d.c, 0) / logged.length).toFixed(1) : 0;

    $('#stat-avg-cal').textContent = `${avgCal.toLocaleString()} kcal`;
    $('#stat-logged-days').textContent = `${logged.length} 日`;
    $('#stat-hit-rate').textContent = `${hitRate}%`;
    $('#chart-target-legend').textContent = `破線: 基本目標 ${baseTarget} kcal（自転車日は個別加算）`;
    $('#stat-avg-pfc').textContent = `平均PFC: P ${avgP}g / F ${avgF}g / C ${avgC}g`;

    const maxVal = Math.max(baseTarget * 1.35, ...days.map(d => Math.max(d.cal, d.dayTarget)), 1000);
    const barW = historyRange === 7 ? 38 : 22;
    const gap = historyRange === 7 ? 10 : 6;
    const svgW = Math.max(320, days.length * (barW + gap) + 20);
    const chartH = 140;
    const targetY = chartH - (baseTarget / maxVal) * (chartH - 20);

    const barsSvg = days.map((d, idx) => {
      const x = 10 + idx * (barW + gap);
      const h = d.cal > 0 ? Math.max(4, (d.cal / maxVal) * (chartH - 20)) : 0;
      const y = chartH - h;
      const color = d.cal > d.dayTarget * 1.05 ? '#ef4444' : '#059669';
      return `
        <g>
          <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="5" fill="${color}" opacity="${d.cal ? 0.9 : 0.15}" />
          ${d.cal > 0 && historyRange === 7 ? `<text x="${x + barW / 2}" y="${y - 4}" text-anchor="middle" font-size="9" fill="#374151">${d.cal}</text>` : ''}
          ${(historyRange === 7 || idx % 5 === 0) ? `<text x="${x + barW / 2}" y="${chartH + 14}" text-anchor="middle" font-size="9" fill="#6b7280">${d.label}</text>` : ''}
        </g>
      `;
    }).join('');

    $('#calorie-chart-container').innerHTML = `
      <svg width="${svgW}" height="${chartH + 22}" viewBox="0 0 ${svgW} ${chartH + 22}">
        <line x1="0" y1="${targetY}" x2="${svgW}" y2="${targetY}" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="4 3" />
        ${barsSvg}
      </svg>
    `;

    renderWeightChart();

    const logList = $('#history-log-list');
    const revLogged = [...logged].reverse();
    if (revLogged.length === 0) {
      logList.innerHTML = `<p class="muted-text small">この期間の食事記録はまだありません。「食事管理」タブから記録すると自動で蓄積されます。</p>`;
    } else {
      logList.innerHTML = revLogged.map(d => `
        <div class="history-acc-item">
          <button type="button" class="history-acc-head" data-acc-toggle="acc-${d.dateStr}">
            <span>${d.dateStr}${d.commuteCal > 0 ? ` 🚲+${d.commuteCal}` : ''}</span>
            <span>${d.cal.toLocaleString()} / ${d.dayTarget.toLocaleString()} kcal（${d.logs.length}件）▾</span>
          </button>
          <div id="acc-${d.dateStr}" class="history-acc-body hidden">
            ${d.logs.map(m => `
              <div class="meal-row">
                ${m.photo ? `<img class="meal-thumb" src="${m.photo}" alt="記録写真" />` : ''}
                <div class="meal-info">
                  <div class="meal-name">${escapeHtml(m.name)}</div>
                  <div class="meal-meta">${m.calories} kcal ・ P:${m.p}g F:${m.f}g C:${m.c}g</div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      `).join('');
    }
  }

  function renderWeightChart() {
    const container = $('#weight-chart-container');
    const hist = [...state.weightHistory].sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
    if (hist.length < 2) {
      container.innerHTML = hist.length === 1
        ? `<p class="muted-text small">現在の記録: ${hist[0].date}（${hist[0].weight} kg）。2件以上記録するとグラフが表示されます。</p>`
        : `<p class="muted-text small">まだ体重の記録がありません。「+ 今日の体重を記録」から追加できます。</p>`;
      return;
    }

    const weights = hist.map(h => h.weight);
    const minW = Math.min(...weights) - 1;
    const maxW = Math.max(...weights) + 1;
    const w = 320, h = 110, pad = 22;
    const pts = hist.map((item, i) => {
      const x = pad + (i / (hist.length - 1)) * (w - pad * 2);
      const y = h - pad - ((item.weight - minW) / Math.max(0.5, maxW - minW)) * (h - pad * 2);
      return { x, y, ...item };
    });

    const poly = pts.map(p => `${p.x},${p.y}`).join(' ');
    container.innerHTML = `
      <svg width="100%" viewBox="0 0 ${w} ${h + 12}">
        <polyline fill="none" stroke="#059669" stroke-width="2.5" points="${poly}" />
        ${pts.map(p => `
          <circle cx="${p.x}" cy="${p.y}" r="3.5" fill="#059669" />
          <text x="${p.x}" y="${p.y - 7}" text-anchor="middle" font-size="9" fill="#374151">${p.weight}</text>
          <text x="${p.x}" y="${h + 4}" text-anchor="middle" font-size="8" fill="#6b7280">${p.date.slice(5)}</text>
        `).join('')}
      </svg>
    `;
  }

  // --- タブ4: 食材・設定 ---
  function renderSettingsTab() {
    const pList = $('#pantry-list');
    if (state.pantry.length === 0) {
      pList.innerHTML = `<p class="muted-text small">手持ち食材が登録されていません。レシート撮影または手動追加で登録してください。</p>`;
    } else {
      pList.innerHTML = state.pantry.map(item => `
        <div class="pantry-row ${item.used ? 'used' : ''}">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <button type="button" class="check-btn ${item.used ? 'checked' : ''}" data-pantry-toggle="${item.id}">✓</button>
            <span class="pantry-cat">${escapeHtml(item.category || '食品')}</span>
            <span style="font-weight:600;font-size:14px;">${escapeHtml(item.name)}</span>
            <span class="muted-text small">${escapeHtml(item.amount || '')}</span>
          </div>
          <button type="button" class="btn-del-mini" data-pantry-del="${item.id}">✕</button>
        </div>
      `).join('');
    }

    const p = state.profile;
    const { bmr, tdee, baseTarget, commuteCal, target, dinnerGuide } = calcMetrics(selectedDateStr);
    const spec = getCommuteSpec();

    $('#settings-target-cal').textContent = target.toLocaleString();
    $('#settings-bmr-tdee').textContent = commuteCal > 0
      ? `基礎代謝: ${bmr} / 総消費: ${tdee} + 🚲自転車 ${commuteCal} kcal`
      : `基礎代謝: ${bmr} kcal / 総消費: ${tdee} kcal`;

    $('#prof-weight').value = p.weight;
    $('#prof-height').value = p.height;
    $('#prof-age').value = p.age;
    $('#prof-gender').value = p.gender;
    $('#prof-activity').value = String(p.activity);
    $('#prof-goal').value = String(p.goalOffset);
    $('#prof-manual-toggle').checked = !!p.useManualTarget;
    $('#prof-manual-cal').value = p.manualTarget || baseTarget;
    $('#manual-cal-wrap').classList.toggle('hidden', !p.useManualTarget);

    $('#prof-dinner-ratio').value = p.dinnerRatio || 40;
    $('#dinner-ratio-label').textContent = `${p.dinnerRatio || 40}%`;
    $('#dinner-cal-guide').textContent = dinnerGuide;

    // 自転車通勤設定
    if ($('#prof-commute-dist')) {
      $('#prof-commute-dist').value = spec.distKm;
      $('#prof-commute-mins').value = spec.mins;
      $('#prof-commute-auto-weekday').checked = p.commuteAutoWeekday !== false;
      $('#commute-calc-preview').innerHTML = `
        現在の体重（${p.weight}kg）・平均時速 <strong>${spec.speedKmh} km/h</strong>（正味 ${spec.netMets} METs）で計算：<br>
        ・<strong>往復（${(spec.distKm * 2).toFixed(1)}km / ${spec.mins * 2}分）：+${spec.roundCal.toLocaleString()} kcal</strong><br>
        ・<strong>片道（${spec.distKm.toFixed(1)}km / ${spec.mins}分）：+${spec.onewayCal.toLocaleString()} kcal</strong>
      `;
    }

    // 平日昼食（献立表）設定
    if ($('#prof-lunch-sheet-rice')) {
      const { sheetGrams, halfSheetGrams, eatGrams } = getRiceConfig();
      $('#prof-lunch-sheet-rice').value = sheetGrams;
      $('#prof-lunch-eat-rice').value = eatGrams;
      const diffNormalG = eatGrams - sheetGrams;
      const diffNormalCal = Math.round((diffNormalG * RICE_PER_100G.cal) / 100);
      const diffNormalC = ((diffNormalG * RICE_PER_100G.c) / 100).toFixed(1);
      const diffHalfG = Math.min(eatGrams, halfSheetGrams) - halfSheetGrams;
      const diffHalfCal = Math.round((diffHalfG * RICE_PER_100G.cal) / 100);

      $('#lunch-rice-preview').innerHTML = `
        白ご飯100g＝156kcal（P:2.5g / F:0.3g / C:37.1g）基準：<br>
        ・通常ご飯（${sheetGrams}g→${eatGrams}g）：<strong>${diffNormalCal >= 0 ? '+' : ''}${diffNormalCal} kcal</strong>（炭水化物 ${Number(diffNormalC) >= 0 ? '+' : ''}${diffNormalC}g）<br>
        ・半ライス（${halfSheetGrams}g→${Math.min(eatGrams, halfSheetGrams)}g）：<strong>${diffHalfCal >= 0 ? '+' : ''}${diffHalfCal} kcal</strong>
      `;

      const lunchDates = Object.keys(state.weekdayLunches).sort();
      const toggleBtn = $('#btn-toggle-lunch-list');
      if (toggleBtn) {
        toggleBtn.textContent = `📋 登録済みの平日昼食（${lunchDates.length}日分）▾`;
      }
      const listEl = $('#registered-lunch-list');
      if (listEl) {
        if (lunchDates.length === 0) {
          listEl.innerHTML = `<p style="font-size:11px;color:#78350f;margin:4px 0;">まだ登録されていません。上のボタンから献立表の写真を読み込んでください。</p>`;
        } else {
          listEl.innerHTML = lunchDates.map(ds => {
            const entry = state.weekdayLunches[ds];
            const adj = calcAdjustedLunch(entry);
            const wd = getWeekdayLabelJP(ds);
            return `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 8px;background:#fff;border:1px solid #fde68a;border-radius:8px;margin-bottom:5px;">
                <div style="min-width:0;flex:1;">
                  <div style="font-size:12px;font-weight:700;color:#0f172a;">${ds.slice(5)}（${wd}） ${escapeHtml(entry.name)}</div>
                  <div style="font-size:11px;color:#92400e;">${adj.calories} kcal（P:${adj.p} / F:${adj.f} / C:${adj.c}）<span style="color:#64748b;">[${escapeHtml(adj.riceLabel)}]</span></div>
                </div>
                <button type="button" data-edit-lunch-date="${ds}" style="border:1px solid #cbd5e1;background:#f8fafc;border-radius:6px;padding:4px 7px;font-size:11px;cursor:pointer;">編集</button>
              </div>
            `;
          }).join('');
        }
      }
    }

    const savedKey = getApiKey();
    const activeModel = (localStorage.getItem(MODEL_CACHE_STORAGE) || '').trim();
    $('#input-api-key').value = savedKey;
    $('#api-key-status').textContent = savedKey
      ? `✅ APIキー設定済み（AI計算有効 / モデル: ${activeModel || 'Flash最新モデル自動選択'}）`
      : 'ℹ️ 未設定（現在はデモAIモードで動作中）';
  }

  // ================= モーダル表示ヘルパー =================
  function renderLunchScheduleConfirmModal() {
    const yearInput = $('#lunch-import-year');
    const monthInput = $('#lunch-import-month');
    const badge = $('#lunch-import-rice-badge');
    const list = $('#lunch-extracted-list');
    if (!yearInput || !monthInput || !list) return;

    yearInput.value = pendingLunchSchedule.year;
    monthInput.value = pendingLunchSchedule.month;
    const { sheetGrams, eatGrams } = getRiceConfig();
    if (badge) badge.textContent = `ご飯 ${sheetGrams}g→${eatGrams}g`;

    const y = pendingLunchSchedule.year;
    const m = pendingLunchSchedule.month;

    list.innerHTML = pendingLunchSchedule.items.map((item, idx) => {
      const valid = isValidDateParts(y, m, item.day);
      const ds = valid ? buildDateStr(y, m, item.day) : '';
      const wd = valid ? getWeekdayLabelJP(ds) : '?';
      const isWd = valid ? isWeekdayDate(ds) : false;
      const adj = calcAdjustedLunch(item);
      const isChecked = item.checked && isWd;

      return `
        <div style="border:1px solid ${isWd ? '#e2e8f0' : '#fecaca'};background:${isWd ? '#fff' : '#fef2f2'};border-radius:10px;padding:9px 10px;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
            <input type="checkbox" ${isChecked ? 'checked' : ''} data-ls-check="${idx}" style="width:18px;height:18px;accent-color:#059669;flex-shrink:0;" />
            <span style="font-size:12px;font-weight:800;color:${isWd ? '#0f172a' : '#b91c1c'};min-width:68px;">${m}/${item.day}（${wd}）${!isWd ? '土日' : ''}</span>
            <input type="text" value="${escapeHtml(item.name)}" data-ls-name="${idx}" style="flex:1;min-width:0;padding:5px 7px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;" />
          </div>
          <div style="display:grid;grid-template-columns:1.25fr 0.75fr;gap:6px;align-items:center;margin-bottom:5px;">
            <select data-ls-ricetype="${idx}" style="padding:5px 6px;border:1px solid #cbd5e1;border-radius:6px;font-size:11px;background:#fff;">
              <option value="normal" ${item.riceType === 'normal' ? 'selected' : ''}>通常ご飯(${sheetGrams}g→${eatGrams}g)</option>
              <option value="half" ${item.riceType === 'half' ? 'selected' : ''}>半ライス(${Math.round(sheetGrams / 2)}g→${Math.min(eatGrams, Math.round(sheetGrams / 2))}g)</option>
              <option value="no_rice" ${item.riceType === 'no_rice' ? 'selected' : ''}>ご飯なし(${sheetGrams}g→0g)</option>
              <option value="as_is" ${item.riceType === 'as_is' ? 'selected' : ''}>表通り(調整なし)</option>
              <option value="none" ${item.riceType === 'none' ? 'selected' : ''}>パン・弁当(調整なし)</option>
            </select>
            <div style="display:flex;align-items:center;gap:4px;">
              <span style="font-size:10px;color:#64748b;">表</span>
              <input type="number" value="${item.baseCal}" data-ls-cal="${idx}" style="width:62px;padding:4px 5px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;" />
              <span style="font-size:10px;color:#64748b;">kcal</span>
            </div>
          </div>
          <div style="font-size:11px;color:#065f46;background:#ecfdf5;padding:4px 8px;border-radius:6px;">
            調整後: <strong>${adj.calories} kcal</strong>（P:${adj.p}g / F:${adj.f}g / C:${adj.c}g ｜ P${adj.pRatio}% F${adj.fRatio}% C${adj.cRatio}%）
          </div>
        </div>
      `;
    }).join('');
  }

  function openEditLunchModal(dateStr) {
    const entry = state.weekdayLunches[dateStr];
    if (!entry) return;
    const wd = getWeekdayLabelJP(dateStr);
    $('#edit-lunch-title').textContent = `🍱 ${dateStr.slice(5)}（${wd}）の昼食を編集`;
    $('#edit-lunch-date').value = dateStr;
    $('#edit-lunch-name').value = entry.name || '';
    $('#edit-lunch-ricetype').value = entry.riceType || 'normal';
    $('#edit-lunch-basecal').value = entry.baseCal || 0;
    $('#edit-lunch-basep').value = entry.baseP || 0;
    $('#edit-lunch-basef').value = entry.baseF || 0;
    $('#edit-lunch-basec').value = entry.baseC || 0;
    openModal('modal-edit-lunch');
  }

  function openMealModal(opts = {}) {
    currentMealDraftPhoto = opts.photo || '';
    currentMealDraftBreakdown = opts.breakdown || [];
    currentMealDraftNote = opts.note || '';

    $('#modal-meal-title').textContent = opts.title || '食事を記録';
    $('#meal-input-timing').value = opts.timing || guessTimingByClock();
    $('#meal-input-name').value = opts.name || '';
    $('#meal-input-cal').value = opts.calories || '';
    $('#meal-input-p').value = opts.p || '';
    $('#meal-input-f').value = opts.f || '';
    $('#meal-input-c').value = opts.c || '';

    const prevWrap = $('#meal-photo-preview-wrap');
    if (currentMealDraftPhoto) {
      prevWrap.classList.remove('hidden');
      $('#meal-photo-preview').src = currentMealDraftPhoto;
      $('#meal-ai-note').textContent = '';
    } else {
      prevWrap.classList.add('hidden');
    }

    renderMealModalBreakdown();
    openModal('modal-meal');
  }

  function renderMealModalBreakdown(errorMsg = '') {
    const wrap = $('#meal-breakdown-wrap');
    const ul = $('#meal-breakdown-list');
    if (!wrap || !ul) return;

    let noteBox = document.getElementById('meal-ai-inline-note');
    if (!noteBox) {
      noteBox = document.createElement('div');
      noteBox.id = 'meal-ai-inline-note';
      noteBox.style.cssText = 'font-size:12px;line-height:1.5;padding:8px 10px;border-radius:8px;margin-bottom:8px;';
      ul.parentNode.insertBefore(noteBox, ul);
    }

    if (errorMsg) {
      wrap.classList.remove('hidden');
      noteBox.style.display = 'block';
      noteBox.style.background = '#fef2f2';
      noteBox.style.color = '#b91c1c';
      noteBox.style.border = '1px solid #fecaca';
      noteBox.textContent = `⚠️ ${errorMsg}`;
      ul.innerHTML = '';
      return;
    }

    if (!currentMealDraftNote && !currentMealDraftBreakdown.length) {
      wrap.classList.add('hidden');
      noteBox.style.display = 'none';
      return;
    }

    wrap.classList.remove('hidden');
    if (currentMealDraftNote) {
      noteBox.style.display = 'block';
      noteBox.style.background = '#ecfdf5';
      noteBox.style.color = '#065f46';
      noteBox.style.border = '1px solid #a7f3d0';
      noteBox.textContent = `✨ ${currentMealDraftNote}`;
    } else {
      noteBox.style.display = 'none';
    }

    ul.innerHTML = currentMealDraftBreakdown.map(b => `
      <li>
        <span>${escapeHtml(b.item)}${b.grams ? `（約${b.grams}g）` : ''}</span>
        <strong>${b.calories} kcal</strong>
      </li>
    `).join('');
  }

  function openAiMenuModal() {
    const { dinnerGuide } = calcMetrics();
    const activeCount = state.pantry.filter(i => !i.used).length;
    $('#ai-menu-pantry-summary').textContent = `${activeCount}品`;
    $('#ai-menu-cal-guide').textContent = `${dinnerGuide} kcal`;

    aiMenuDaySelection = {};
    WEEKDAYS.forEach(w => {
      aiMenuDaySelection[w.key] = !state.weeklyMenu[w.key].excluded;
    });
    renderAiMenuDayToggles();
    openModal('modal-ai-menu');
  }

  function renderAiMenuDayToggles() {
    $('#ai-menu-day-toggles').innerHTML = WEEKDAYS.map(w => {
      const on = aiMenuDaySelection[w.key];
      return `
        <button type="button" class="day-toggle-btn ${on ? '' : 'off'}" data-ai-day="${w.key}">
          <span>${w.label}</span>
          <span>${on ? '作成' : '除く'}</span>
        </button>
      `;
    }).join('');
  }

  function openEditDinnerModal(dayKey) {
    editingDinnerDayKey = dayKey;
    const wd = WEEKDAYS.find(w => w.key === dayKey);
    const m = state.weeklyMenu[dayKey];
    $('#modal-edit-dinner-title').textContent = `${wd.full}の夕食献立`;
    $('#edit-dinner-name').value = m.name || '';
    $('#edit-dinner-ingredients').value = m.ingredients || '';
    $('#edit-dinner-cal').value = m.calories || '';
    $('#edit-dinner-p').value = m.p || '';
    $('#edit-dinner-f').value = m.f || '';
    $('#edit-dinner-c').value = m.c || '';
    openModal('modal-edit-dinner');
  }

  function openRecipeModal() {
    $('#recipe-target-day').innerHTML = WEEKDAYS.map(w => `<option value="${w.key}">${w.full}</option>`).join('');
    const activePantry = state.pantry.filter(i => !i.used).slice(0, 10);
    $('#recipe-pantry-chips').innerHTML = activePantry.map(i =>
      `<button type="button" class="chip-btn" data-chip-word="${escapeHtml(i.name)}">+ ${escapeHtml(i.name)}</button>`
    ).join('');
    openModal('modal-recipe');
  }

  function renderReceiptConfirmModal() {
    const list = $('#receipt-extracted-list');
    list.innerHTML = pendingReceiptItems.map((item, idx) => `
      <div class="extracted-row">
        <input type="checkbox" checked data-ext-check="${idx}" class="switch-input" />
        <input type="text" value="${escapeHtml(item.name)}" data-ext-name="${idx}" />
        <input type="text" value="${escapeHtml(item.amount || '')}" placeholder="分量" data-ext-amount="${idx}" />
      </div>
    `).join('');
  }

  // ================= 連動トグル処理 =================
  function toggleLinkedLunch(dateStr) {
    const entry = state.weekdayLunches[dateStr];
    if (!entry) return;
    const adj = calcAdjustedLunch(entry);

    if (!state.dailyLogs[dateStr]) state.dailyLogs[dateStr] = [];
    const logs = state.dailyLogs[dateStr];
    const existingIdx = logs.findIndex(x => x.fromLunchDate === dateStr);

    if (existingIdx >= 0) {
      logs.splice(existingIdx, 1);
      showToast('献立表の昼食チェックを解除しました');
    } else {
      logs.push({
        id: 'lunch_' + Date.now(),
        timing: 'lunch',
        name: buildLunchLogName(entry, adj),
        calories: adj.calories,
        p: adj.p,
        f: adj.f,
        c: adj.c,
        breakdown: [
          {
            item: `献立表ベース ${adj.baseCal}kcal (${adj.riceLabel})`,
            grams: 0,
            calories: adj.calories
          }
        ],
        photo: '',
        fromLunchDate: dateStr
      });
      showToast(`昼食（${adj.calories} kcal・${adj.riceLabel}）を記録しました`);
    }
    saveState();
    renderAll();
  }

  function toggleLinkedDinner(dayKey) {
    const week = getCurrentWeekMap();
    const dayInfo = week.find(w => w.key === dayKey);
    if (!dayInfo) return;
    const menu = state.weeklyMenu[dayKey];
    if (!menu || !menu.name) return;

    if (!state.dailyLogs[dayInfo.dateStr]) state.dailyLogs[dayInfo.dateStr] = [];
    const logs = state.dailyLogs[dayInfo.dateStr];
    const existingIdx = logs.findIndex(x => x.fromMenuDay === dayKey);

    if (existingIdx >= 0) {
      logs.splice(existingIdx, 1);
      showToast('夕食の摂取チェックを解除しました');
    } else {
      logs.push({
        id: 'menu_' + Date.now(),
        timing: 'dinner',
        name: menu.name,
        calories: menu.calories,
        p: menu.p,
        f: menu.f,
        c: menu.c,
        breakdown: menu.breakdown || [],
        photo: '',
        fromMenuDay: dayKey
      });
      showToast(`${dayInfo.full}の夕食を摂取済にしました`);
    }
    saveState();
    renderAll();
  }

  // ================= イベント登録 =================
  function bindEvents() {
    ensureDynamicUI();

    const tabTitles = {
      meals: ['食事管理', 'AI検索＆成分表ベース計算'],
      menu: ['夕食献立（月〜日）', '手持ち食材から必要な曜日だけ作成'],
      history: ['推移・履歴', '日別カロリー・PFC・体重ログ'],
      settings: ['食材・設定', 'レシート読込・献立表・身体データ']
    };

    $$('.nav-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        $$('.nav-item').forEach(b => b.classList.toggle('active', b === btn));
        $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tab}`));
        $('#header-title').textContent = tabTitles[tab][0];
        $('#header-subtitle').textContent = tabTitles[tab][1];
        renderAll();
      });
    });

    $$('[data-close]').forEach(btn => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    $$('.modal-backdrop').forEach(bg => {
      bg.addEventListener('click', e => { if (e.target === bg) closeModal(bg.id); });
    });

    $('#meal-weekday-strip').addEventListener('click', e => {
      const btn = e.target.closest('[data-date]');
      if (!btn) return;
      selectedDateStr = btn.dataset.date;
      renderMealsTab();
    });

    // 自転車通勤チェックボックス＆往復/片道切替
    $('#chk-daily-commute').addEventListener('change', e => {
      const checked = e.target.checked;
      state.commuteLogs[selectedDateStr] = checked ? 'round' : 'none';
      saveState();
      renderAll();
      const cal = getCommuteCaloriesForDate(selectedDateStr);
      showToast(checked ? `自転車通勤（+${cal} kcal）を加算しました` : 'この日は自転車通勤をOFFにしました');
    });

    $('#commute-trip-toggle').addEventListener('click', e => {
      const btn = e.target.closest('[data-trip]');
      if (!btn) return;
      const trip = btn.dataset.trip;
      state.commuteLogs[selectedDateStr] = trip;
      saveState();
      renderAll();
      const cal = getCommuteCaloriesForDate(selectedDateStr);
      showToast(`自転車通勤（${trip === 'round' ? '往復' : '片道'} +${cal} kcal）に切り替えました`);
    });

    // 平日昼食（献立表）連動ボックス内イベント
    $('#linked-lunch-box').addEventListener('click', e => {
      if (e.target.closest('#btn-toggle-linked-lunch')) {
        toggleLinkedLunch(selectedDateStr);
        return;
      }
      if (e.target.closest('#btn-quick-lunch-album')) {
        $('#input-lunch-sheet-album').click();
        return;
      }
      if (e.target.closest('#btn-edit-today-lunch')) {
        openEditLunchModal(selectedDateStr);
        return;
      }
      const rtBtn = e.target.closest('[data-lunch-ricetype]');
      if (rtBtn && state.weekdayLunches[selectedDateStr]) {
        state.weekdayLunches[selectedDateStr].riceType = rtBtn.dataset.lunchRicetype;
        syncLoggedLunchForDate(selectedDateStr);
        saveState();
        renderAll();
        const adj = calcAdjustedLunch(state.weekdayLunches[selectedDateStr]);
        showToast(`${adj.riceLabel}（${adj.calories} kcal）に変更しました`);
      }
    });

    // 献立表写真アップロード（設定タブ＆食事管理タブ共通）
    $('#btn-lunch-sheet-camera').addEventListener('click', () => $('#input-lunch-sheet-camera').click());
    $('#btn-lunch-sheet-album').addEventListener('click', () => $('#input-lunch-sheet-album').click());
    $('#input-lunch-sheet-camera').addEventListener('change', e => {
      if (e.target.files[0]) analyzeLunchSchedulePhoto(e.target.files[0]);
      e.target.value = '';
    });
    $('#input-lunch-sheet-album').addEventListener('change', e => {
      if (e.target.files[0]) analyzeLunchSchedulePhoto(e.target.files[0]);
      e.target.value = '';
    });

    // 献立表確認モーダル内イベント
    $('#lunch-import-year').addEventListener('change', e => {
      pendingLunchSchedule.year = parseInt(e.target.value, 10) || new Date().getFullYear();
      renderLunchScheduleConfirmModal();
    });
    $('#lunch-import-month').addEventListener('change', e => {
      pendingLunchSchedule.month = Math.max(1, Math.min(12, parseInt(e.target.value, 10) || 1));
      renderLunchScheduleConfirmModal();
    });
    $('#lunch-extracted-list').addEventListener('change', e => {
      const chk = e.target.closest('[data-ls-check]');
      if (chk) {
        pendingLunchSchedule.items[Number(chk.dataset.lsCheck)].checked = chk.checked;
        return;
      }
      const nameEl = e.target.closest('[data-ls-name]');
      if (nameEl) {
        pendingLunchSchedule.items[Number(nameEl.dataset.lsName)].name = nameEl.value.trim();
        return;
      }
      const rtEl = e.target.closest('[data-ls-ricetype]');
      if (rtEl) {
        pendingLunchSchedule.items[Number(rtEl.dataset.lsRicetype)].riceType = rtEl.value;
        renderLunchScheduleConfirmModal();
        return;
      }
      const calEl = e.target.closest('[data-ls-cal]');
      if (calEl) {
        const idx = Number(calEl.dataset.lsCal);
        const item = pendingLunchSchedule.items[idx];
        const newCal = Math.max(50, Math.round(Number(calEl.value) || item.baseCal));
        const ratio = item.baseCal > 0 ? newCal / item.baseCal : 1;
        item.baseCal = newCal;
        item.baseP = +(item.baseP * ratio).toFixed(1);
        item.baseF = +(item.baseF * ratio).toFixed(1);
        item.baseC = +(item.baseC * ratio).toFixed(1);
        renderLunchScheduleConfirmModal();
      }
    });

    $('#btn-confirm-lunch-schedule').addEventListener('click', () => {
      const y = pendingLunchSchedule.year;
      const m = pendingLunchSchedule.month;
      let savedCount = 0;

      pendingLunchSchedule.items.forEach(item => {
        if (!item.checked || !item.name) return;
        if (!isValidDateParts(y, m, item.day)) return;
        const ds = buildDateStr(y, m, item.day);
        if (!isWeekdayDate(ds)) return; // 平日（月〜金）のみ登録

        state.weekdayLunches[ds] = {
          name: item.name,
          baseCal: item.baseCal,
          baseP: item.baseP,
          baseF: item.baseF,
          baseC: item.baseC,
          riceType: item.riceType
        };
        syncLoggedLunchForDate(ds);
        savedCount++;
      });

      saveState();
      closeModal('modal-lunch-schedule');
      renderAll();
      showToast(`平日の昼食を ${savedCount} 日分登録しました`);
    });

    // 設定タブ：登録済み平日昼食一覧の開閉・編集・全削除
    $('#btn-toggle-lunch-list').addEventListener('click', () => {
      $('#registered-lunch-list').classList.toggle('hidden');
    });
    $('#registered-lunch-list').addEventListener('click', e => {
      const btn = e.target.closest('[data-edit-lunch-date]');
      if (btn) openEditLunchModal(btn.dataset.editLunchDate);
    });
    $('#btn-clear-lunch-schedule').addEventListener('click', () => {
      if (!confirm('登録されている献立表の平日昼食をすべて削除しますか？')) return;
      state.weekdayLunches = {};
      saveState();
      renderAll();
      showToast('献立表の平日昼食をすべて削除しました');
    });

    // 単日昼食編集モーダル保存・削除
    $('#btn-save-edit-lunch').addEventListener('click', () => {
      const ds = $('#edit-lunch-date').value;
      const name = $('#edit-lunch-name').value.trim();
      if (!ds || !name) { showToast('メニュー名を入力してください'); return; }
      state.weekdayLunches[ds] = {
        name,
        riceType: $('#edit-lunch-ricetype').value,
        baseCal: Math.max(50, Math.round(Number($('#edit-lunch-basecal').value) || 0)),
        baseP: Math.max(0, Number($('#edit-lunch-basep').value) || 0),
        baseF: Math.max(0, Number($('#edit-lunch-basef').value) || 0),
        baseC: Math.max(0, Number($('#edit-lunch-basec').value) || 0)
      };
      syncLoggedLunchForDate(ds);
      saveState();
      closeModal('modal-edit-lunch');
      renderAll();
      showToast('昼食メニューを更新しました');
    });

    $('#btn-delete-edit-lunch').addEventListener('click', () => {
      const ds = $('#edit-lunch-date').value;
      if (!ds) return;
      delete state.weekdayLunches[ds];
      saveState();
      closeModal('modal-edit-lunch');
      renderAll();
      showToast('この日の献立表昼食を削除しました');
    });

    $('#linked-dinner-box').addEventListener('click', e => {
      if (e.target.closest('#btn-toggle-linked-dinner')) {
        const dayInfo = findDayInfoByDate(selectedDateStr);
        if (dayInfo) toggleLinkedDinner(dayInfo.key);
      }
    });

    $('#daily-meal-sections').addEventListener('click', e => {
      const delBtn = e.target.closest('[data-del-meal]');
      if (!delBtn) return;
      const id = delBtn.dataset.delMeal;
      state.dailyLogs[selectedDateStr] = (state.dailyLogs[selectedDateStr] || []).filter(m => m.id !== id);
      saveState();
      renderAll();
      showToast('食事記録を削除しました');
    });

    $('#btn-meal-camera').addEventListener('click', () => $('#input-meal-camera').click());
    $('#btn-meal-album').addEventListener('click', () => $('#input-meal-album').click());
    $('#input-meal-camera').addEventListener('change', e => {
      if (e.target.files[0]) analyzeMealPhoto(e.target.files[0]);
      e.target.value = '';
    });
    $('#input-meal-album').addEventListener('change', e => {
      if (e.target.files[0]) analyzeMealPhoto(e.target.files[0]);
      e.target.value = '';
    });
    $('#btn-meal-manual').addEventListener('click', () => openMealModal({ title: '食事を手入力 / AI検索計算' }));

    $('#btn-estimate-text-cal').addEventListener('click', async () => {
      const res = await estimateNutritionFromText($('#meal-input-name').value);
      if (!res) return;
      if (res._error) {
        renderMealModalBreakdown(res._error);
        return;
      }
      const cal = Math.round(res.calories || 0);
      const pVal = Number(res.p || 0);
      const fVal = Number(res.f || 0);
      const cVal = Number(res.c || 0);
      $('#meal-input-cal').value = cal;
      $('#meal-input-p').value = pVal;
      $('#meal-input-f').value = fVal;
      $('#meal-input-c').value = cVal;
      const groundedTag = res._grounded ? '（Web検索参照）' : '';
      currentMealDraftNote = (res.note || `目安カロリー: ${cal.toLocaleString()} kcal`) + groundedTag;
      currentMealDraftBreakdown = Array.isArray(res.breakdown) ? res.breakdown : [];
      renderMealModalBreakdown();
      renderSettingsTab();
      showToast(`約 ${cal.toLocaleString()} kcal で算出しました`);
    });

    $('#btn-eiyou-meal-search').addEventListener('click', () => {
      openEiyouKeisan($('#meal-input-name').value);
    });

    $('#btn-save-meal-entry').addEventListener('click', () => {
      const name = $('#meal-input-name').value.trim();
      if (!name) { showToast('料理名を入力してください'); return; }
      if (!state.dailyLogs[selectedDateStr]) state.dailyLogs[selectedDateStr] = [];
      state.dailyLogs[selectedDateStr].push({
        id: 'meal_' + Date.now(),
        timing: $('#meal-input-timing').value,
        name,
        calories: Math.round(Number($('#meal-input-cal').value) || 0),
        p: Number($('#meal-input-p').value) || 0,
        f: Number($('#meal-input-f').value) || 0,
        c: Number($('#meal-input-c').value) || 0,
        breakdown: currentMealDraftBreakdown,
        photo: currentMealDraftPhoto
      });
      saveState();
      closeModal('modal-meal');
      renderAll();
      showToast('食事を記録しました');
    });

    // タブ2: 夕食献立
    $('#btn-open-ai-menu').addEventListener('click', openAiMenuModal);
    $('#btn-open-recipe-search').addEventListener('click', openRecipeModal);

    $('#ai-menu-day-toggles').addEventListener('click', e => {
      const btn = e.target.closest('[data-ai-day]');
      if (!btn) return;
      const k = btn.dataset.aiDay;
      aiMenuDaySelection[k] = !aiMenuDaySelection[k];
      renderAiMenuDayToggles();
    });

    $('#btn-run-ai-menu').addEventListener('click', () => {
      const targets = WEEKDAYS.map(w => w.key).filter(k => aiMenuDaySelection[k]);
      generateDinnersWithAI(targets, $('#ai-menu-pref').value.trim());
    });

    $('#weekly-menu-list').addEventListener('click', e => {
      const regen = e.target.closest('[data-menu-regen]');
      if (regen) { generateDinnersWithAI([regen.dataset.menuRegen], ''); return; }

      const edit = e.target.closest('[data-menu-edit]');
      if (edit) { openEditDinnerModal(edit.dataset.menuEdit); return; }

      const exc = e.target.closest('[data-menu-exclude]');
      if (exc) {
        const k = exc.dataset.menuExclude;
        state.weeklyMenu[k].excluded = !state.weeklyMenu[k].excluded;
        saveState();
        renderAll();
        return;
      }

      const eaten = e.target.closest('[data-menu-eaten]');
      if (eaten) { toggleLinkedDinner(eaten.dataset.menuEaten); }
    });

    $('#btn-estimate-dinner-cal').addEventListener('click', async () => {
      const res = await estimateNutritionFromText($('#edit-dinner-name').value);
      if (!res || res._error) return;
      $('#edit-dinner-cal').value = Math.round(res.calories || 0);
      $('#edit-dinner-p').value = Number(res.p || 0);
      $('#edit-dinner-f').value = Number(res.f || 0);
      $('#edit-dinner-c').value = Number(res.c || 0);
    });

    $('#btn-eiyou-dinner-search').addEventListener('click', () => {
      openEiyouKeisan($('#edit-dinner-name').value);
    });

    $('#btn-save-edit-dinner').addEventListener('click', () => {
      state.weeklyMenu[editingDinnerDayKey] = {
        ...state.weeklyMenu[editingDinnerDayKey],
        name: $('#edit-dinner-name').value.trim(),
        ingredients: $('#edit-dinner-ingredients').value.trim(),
        calories: Math.round(Number($('#edit-dinner-cal').value) || 0),
        p: Number($('#edit-dinner-p').value) || 0,
        f: Number($('#edit-dinner-f').value) || 0,
        c: Number($('#edit-dinner-c').value) || 0,
        excluded: false
      };
      saveState();
      closeModal('modal-edit-dinner');
      renderAll();
      showToast('夕食献立を保存しました');
    });

    $('#recipe-pantry-chips').addEventListener('click', e => {
      const chip = e.target.closest('[data-chip-word]');
      if (!chip) return;
      const input = $('#recipe-search-keyword');
      input.value = (input.value + ' ' + chip.dataset.chipWord).trim();
    });

    $$('[data-site]').forEach(btn => {
      btn.addEventListener('click', () => {
        const kw = $('#recipe-search-keyword').value.trim();
        const enc = encodeURIComponent(kw);
        const site = btn.dataset.site;
        if (site === 'eiyou') { openEiyouKeisan(kw); return; }
        const urls = {
          cookpad: kw ? `https://cookpad.com/jp/search/${enc}` : 'https://cookpad.com/',
          kurashiru: kw ? `https://www.kurashiru.com/search?query=${enc}` : 'https://www.kurashiru.com/',
          delish: kw ? `https://delishkitchen.tv/search?q=${enc}` : 'https://delishkitchen.tv/'
        };
        window.open(urls[site], '_blank', 'noopener,noreferrer');
      });
    });

    $('#btn-estimate-recipe-cal').addEventListener('click', async () => {
      const res = await estimateNutritionFromText($('#recipe-import-name').value);
      if (!res || res._error) return;
      $('#recipe-import-cal').value = Math.round(res.calories || 0);
      $('#recipe-import-p').value = Number(res.p || 0);
      $('#recipe-import-f').value = Number(res.f || 0);
      $('#recipe-import-c').value = Number(res.c || 0);
    });

    $('#btn-import-recipe').addEventListener('click', () => {
      const name = $('#recipe-import-name').value.trim();
      if (!name) { showToast('料理名を入力してください'); return; }
      const dayKey = $('#recipe-target-day').value;
      state.weeklyMenu[dayKey] = {
        name,
        ingredients: $('#recipe-search-keyword').value.trim(),
        calories: Math.round(Number($('#recipe-import-cal').value) || 0),
        p: Number($('#recipe-import-p').value) || 0,
        f: Number($('#recipe-import-f').value) || 0,
        c: Number($('#recipe-import-c').value) || 0,
        breakdown: [],
        excluded: false
      };
      saveState();
      closeModal('modal-recipe');
      renderAll();
      showToast('レシピを夕食献立に登録しました');
    });

    // タブ3: 推移・履歴
    $('#history-range-toggle').addEventListener('click', e => {
      const btn = e.target.closest('[data-range]');
      if (!btn) return;
      historyRange = Number(btn.dataset.range);
      $$('#history-range-toggle .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderHistoryTab();
    });

    $('#history-log-list').addEventListener('click', e => {
      const btn = e.target.closest('[data-acc-toggle]');
      if (!btn) return;
      const target = document.getElementById(btn.dataset.accToggle);
      if (target) target.classList.toggle('hidden');
    });

    $('#btn-quick-weight').addEventListener('click', () => {
      const input = prompt('今日の体重 (kg) を入力してください', String(state.profile.weight));
      const val = parseFloat(input);
      if (!val || val <= 0) return;
      recordWeight(val);
    });

    $('#btn-load-sample-history').addEventListener('click', () => {
      const today = new Date();
      const { baseTarget } = calcMetrics();
      for (let i = 1; i <= 6; i++) {
        const dt = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        const ds = formatDate(dt);
        if (!state.dailyLogs[ds] || state.dailyLogs[ds].length === 0) {
          const offset = (i % 3 - 1) * 140;
          const total = Math.max(1300, baseTarget + offset);
          state.dailyLogs[ds] = [
            { id: `s_${i}_1`, timing: 'breakfast', name: '納豆ご飯・味噌汁', calories: Math.round(total * 0.25), p: 18, f: 9, c: 62 },
            { id: `s_${i}_2`, timing: 'lunch', name: '鶏むね肉定食', calories: Math.round(total * 0.35), p: 36, f: 16, c: 82 },
            { id: `s_${i}_3`, timing: 'dinner', name: '焼き魚・副菜・ご飯', calories: Math.round(total * 0.4), p: 32, f: 18, c: 85 }
          ];
        }
      }
      saveState();
      renderAll();
      showToast('過去6日分のデモ履歴を追加しました');
    });

    // タブ4: 食材・設定
    $('#btn-receipt-camera').addEventListener('click', () => $('#input-receipt-camera').click());
    $('#btn-receipt-album').addEventListener('click', () => $('#input-receipt-album').click());
    $('#input-receipt-camera').addEventListener('change', e => {
      if (e.target.files[0]) analyzeReceiptPhoto(e.target.files[0]);
      e.target.value = '';
    });
    $('#input-receipt-album').addEventListener('change', e => {
      if (e.target.files[0]) analyzeReceiptPhoto(e.target.files[0]);
      e.target.value = '';
    });

    $('#btn-confirm-receipt-items').addEventListener('click', () => {
      let added = 0;
      pendingReceiptItems.forEach((item, idx) => {
        const chk = $(`[data-ext-check="${idx}"]`);
        if (chk && chk.checked) {
          const name = $(`[data-ext-name="${idx}"]`).value.trim();
          const amount = $(`[data-ext-amount="${idx}"]`).value.trim();
          if (name) {
            state.pantry.push({
              id: 'p_' + Date.now() + '_' + idx,
              name,
              amount,
              category: item.category || '食品',
              used: false
            });
            added++;
          }
        }
      });
      saveState();
      closeModal('modal-receipt');
      renderAll();
      showToast(`${added}品の食材を追加しました`);
    });

    $('#btn-add-pantry-manual').addEventListener('click', () => {
      const name = prompt('追加する食材名（例：鶏むね肉 300g）');
      if (!name || !name.trim()) return;
      state.pantry.push({
        id: 'p_' + Date.now(),
        name: name.trim(),
        amount: '',
        category: '食品',
        used: false
      });
      saveState();
      renderAll();
    });

    $('#pantry-list').addEventListener('click', e => {
      const tog = e.target.closest('[data-pantry-toggle]');
      if (tog) {
        const item = state.pantry.find(x => x.id === tog.dataset.pantryToggle);
        if (item) item.used = !item.used;
        saveState();
        renderAll();
        return;
      }
      const del = e.target.closest('[data-pantry-del]');
      if (del) {
        state.pantry = state.pantry.filter(x => x.id !== del.dataset.pantryDel);
        saveState();
        renderAll();
      }
    });

    const bindProfileUpdate = () => {
      const p = state.profile;
      p.weight = Math.max(20, parseFloat($('#prof-weight').value) || p.weight);
      p.height = Math.max(100, parseFloat($('#prof-height').value) || p.height);
      p.age = Math.max(10, parseInt($('#prof-age').value, 10) || p.age);
      p.gender = $('#prof-gender').value;
      p.activity = parseFloat($('#prof-activity').value) || 1.55;
      p.goalOffset = parseInt($('#prof-goal').value, 10) || 0;
      p.useManualTarget = $('#prof-manual-toggle').checked;
      p.manualTarget = parseInt($('#prof-manual-cal').value, 10) || p.manualTarget;
      p.dinnerRatio = parseInt($('#prof-dinner-ratio').value, 10) || 40;
      if ($('#prof-commute-dist')) {
        p.commuteDistanceKm = Math.max(0.5, parseFloat($('#prof-commute-dist').value) || 8.5);
        p.commuteMinutes = Math.max(5, parseInt($('#prof-commute-mins').value, 10) || 30);
        p.commuteAutoWeekday = $('#prof-commute-auto-weekday').checked;
      }
      if ($('#prof-lunch-sheet-rice')) {
        p.lunchSheetRiceGrams = Math.max(50, Math.min(600, parseInt($('#prof-lunch-sheet-rice').value, 10) || 260));
        const rawEat = parseInt($('#prof-lunch-eat-rice').value, 10);
        p.lunchEatRiceGrams = Number.isNaN(rawEat) ? 100 : Math.max(0, Math.min(600, rawEat));
        syncAllLoggedLunches();
      }
      saveState();
      renderAll();
    };

    [
      '#prof-weight', '#prof-height', '#prof-age', '#prof-gender',
      '#prof-activity', '#prof-goal', '#prof-manual-toggle', '#prof-manual-cal',
      '#prof-dinner-ratio', '#prof-commute-dist', '#prof-commute-mins', '#prof-commute-auto-weekday',
      '#prof-lunch-sheet-rice', '#prof-lunch-eat-rice'
    ].forEach(sel => {
      const el = $(sel);
      if (el) el.addEventListener('change', bindProfileUpdate);
    });

    $('#btn-save-weight-log').addEventListener('click', () => recordWeight(state.profile.weight));

    $('#btn-save-api-key').addEventListener('click', () => {
      const val = $('#input-api-key').value.trim();
      localStorage.setItem(API_KEY_STORAGE, val);
      localStorage.removeItem(MODEL_CACHE_STORAGE);
      renderSettingsTab();
      showToast('Gemini APIキーを保存しました');
    });

    $('#btn-clear-api-key').addEventListener('click', () => {
      localStorage.removeItem(API_KEY_STORAGE);
      localStorage.removeItem(MODEL_CACHE_STORAGE);
      renderSettingsTab();
      showToast('APIキーをクリアしました');
    });

    $('#btn-reset-week-menu').addEventListener('click', () => {
      if (!confirm('今週の夕食献立（月〜日）をすべて未設定に戻しますか？')) return;
      state.weeklyMenu = defaultState().weeklyMenu;
      saveState();
      renderAll();
      showToast('今週の献立をクリアしました');
    });

    $('#btn-reset-all').addEventListener('click', () => {
      if (!confirm('食事履歴・献立・食材をすべて初期化しますか？')) return;
      state = defaultState();
      saveState();
      renderAll();
      showToast('全データを初期化しました');
    });
  }

  function recordWeight(weightVal) {
    const todayStr = formatDate(new Date());
    state.profile.weight = weightVal;
    const idx = state.weightHistory.findIndex(h => h.date === todayStr);
    if (idx >= 0) state.weightHistory[idx].weight = weightVal;
    else state.weightHistory.push({ date: todayStr, weight: weightVal });
    saveState();
    renderAll();
    showToast(`${todayStr} の体重（${weightVal} kg）を記録しました`);
  }

  // ================= 起動 =================
  bindEvents();
  renderAll();
})();
