import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from 'hono/cloudflare-workers'

type Bindings = {
  DB: D1Database
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('/api/*', cors())
app.use('/static/*', serveStatic({ root: './' }))

// ============================================================
// メニューマスタ API
// ============================================================

// メニュー一覧取得
app.get('/api/menus', async (c) => {
  const { DB } = c.env
  const category = c.req.query('category') // 'main' | 'side' | undefined
  const activeOnly = c.req.query('active') !== 'false'

  let query = `
    SELECT 
      m.*,
      MAX(dr.record_date) as last_served_date,
      COUNT(dmi.id) as total_served,
      CAST(julianday('now') - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id
    WHERE 1=1
  `
  const params: (string | number)[] = []

  if (category) {
    query += ` AND m.category = ?`
    params.push(category)
  }
  if (activeOnly) {
    query += ` AND m.is_active = 1`
  }
  query += ` GROUP BY m.id ORDER BY m.category, m.name`

  const result = await DB.prepare(query).bind(...params).all()
  return c.json({ success: true, data: result.results })
})

// メニュー詳細取得
app.get('/api/menus/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const menu = await DB.prepare(`SELECT * FROM menus WHERE id = ?`).bind(id).first()
  if (!menu) return c.json({ success: false, error: 'Not found' }, 404)
  return c.json({ success: true, data: menu })
})

// メニュー追加
app.post('/api/menus', async (c) => {
  const { DB } = c.env
  const body = await c.req.json()
  const { name, category, requires_chief, notes } = body

  if (!name || !category) {
    return c.json({ success: false, error: 'name と category は必須です' }, 400)
  }

  const result = await DB.prepare(`
    INSERT INTO menus (name, category, requires_chief, notes)
    VALUES (?, ?, ?, ?)
  `).bind(name, category, requires_chief ? 1 : 0, notes || '').run()

  return c.json({ success: true, id: result.meta.last_row_id })
})

// メニュー更新
app.put('/api/menus/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const body = await c.req.json()

  // 既存データを取得して、送られてきた値で上書き（部分更新対応）
  const existing = await DB.prepare(`SELECT * FROM menus WHERE id=?`).bind(id).first() as any
  if (!existing) return c.json({ success: false, error: 'Not found' }, 404)

  const name        = body.name        !== undefined ? body.name        : existing.name
  const category    = body.category    !== undefined ? body.category    : existing.category
  const requires_chief = body.requires_chief !== undefined ? body.requires_chief : existing.requires_chief
  const notes       = body.notes       !== undefined ? body.notes       : existing.notes
  const is_active   = body.is_active   !== undefined ? body.is_active   : existing.is_active

  await DB.prepare(`
    UPDATE menus SET name=?, category=?, requires_chief=?, notes=?, is_active=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).bind(name, category, requires_chief ? 1 : 0, notes || '', is_active ? 1 : 0, id).run()

  return c.json({ success: true })
})

// メニュー削除（論理削除）
app.delete('/api/menus/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  await DB.prepare(`UPDATE menus SET is_active=0, updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(id).run()
  return c.json({ success: true })
})

// ============================================================
// 日次記録 API
// ============================================================

// 日次記録一覧（最新30件）
app.get('/api/records', async (c) => {
  const { DB } = c.env
  const limit = parseInt(c.req.query('limit') || '30')

  const records = await DB.prepare(`
    SELECT dr.*,
      GROUP_CONCAT(
        CASE WHEN dmi.item_type='main' THEN m.name END
      ) as main_menus,
      GROUP_CONCAT(
        CASE WHEN dmi.item_type='side' THEN m.name END
      ) as side_menus
    FROM daily_records dr
    LEFT JOIN daily_menu_items dmi ON dr.id = dmi.record_id
    LEFT JOIN menus m ON dmi.menu_id = m.id
    GROUP BY dr.id
    ORDER BY dr.record_date DESC
    LIMIT ?
  `).bind(limit).all()

  return c.json({ success: true, data: records.results })
})

// 日次記録詳細
app.get('/api/records/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')

  const record = await DB.prepare(`SELECT * FROM daily_records WHERE id=?`).bind(id).first()
  if (!record) return c.json({ success: false, error: 'Not found' }, 404)

  const items = await DB.prepare(`
    SELECT dmi.*, m.name, m.category, m.requires_chief
    FROM daily_menu_items dmi
    JOIN menus m ON dmi.menu_id = m.id
    WHERE dmi.record_id = ?
    ORDER BY dmi.item_type, dmi.sort_order
  `).bind(id).all()

  return c.json({ success: true, data: { ...record, items: items.results } })
})

// 日付で記録を取得
app.get('/api/records/date/:date', async (c) => {
  const { DB } = c.env
  const date = c.req.param('date')

  const record = await DB.prepare(`SELECT * FROM daily_records WHERE record_date=?`).bind(date).first()
  if (!record) return c.json({ success: true, data: null })

  const items = await DB.prepare(`
    SELECT dmi.*, m.name, m.category, m.requires_chief
    FROM daily_menu_items dmi
    JOIN menus m ON dmi.menu_id = m.id
    WHERE dmi.record_id = ?
    ORDER BY dmi.item_type, dmi.sort_order
  `).bind((record as any).id).all()

  return c.json({ success: true, data: { ...record, items: items.results } })
})

// 日次記録の登録・更新（upsert）
app.post('/api/records', async (c) => {
  const { DB } = c.env
  const body = await c.req.json()
  const { record_date, chief_present, notes, main_menu_ids, side_menu_ids } = body

  if (!record_date) {
    return c.json({ success: false, error: 'record_date は必須です' }, 400)
  }

  // 既存レコードを確認
  const existing = await DB.prepare(`SELECT id FROM daily_records WHERE record_date=?`).bind(record_date).first() as any

  let recordId: number

  if (existing) {
    // 更新
    recordId = existing.id
    await DB.prepare(`
      UPDATE daily_records SET chief_present=?, notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
    `).bind(chief_present ? 1 : 0, notes || '', recordId).run()
    // 明細を一旦削除
    await DB.prepare(`DELETE FROM daily_menu_items WHERE record_id=?`).bind(recordId).run()
  } else {
    // 新規
    const result = await DB.prepare(`
      INSERT INTO daily_records (record_date, chief_present, notes) VALUES (?,?,?)
    `).bind(record_date, chief_present ? 1 : 0, notes || '').run()
    recordId = result.meta.last_row_id as number
  }

  // メイン明細挿入
  if (main_menu_ids && main_menu_ids.length > 0) {
    for (let i = 0; i < main_menu_ids.length; i++) {
      await DB.prepare(`
        INSERT INTO daily_menu_items (record_id, menu_id, item_type, sort_order) VALUES (?,?,'main',?)
      `).bind(recordId, main_menu_ids[i], i).run()
    }
  }

  // 副菜明細挿入
  if (side_menu_ids && side_menu_ids.length > 0) {
    for (let i = 0; i < side_menu_ids.length; i++) {
      await DB.prepare(`
        INSERT INTO daily_menu_items (record_id, menu_id, item_type, sort_order) VALUES (?,?,'side',?)
      `).bind(recordId, side_menu_ids[i], i).run()
    }
  }

  return c.json({ success: true, id: recordId })
})

// 日次記録削除
app.delete('/api/records/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  await DB.prepare(`DELETE FROM daily_records WHERE id=?`).bind(id).run()
  return c.json({ success: true })
})

// ============================================================
// 分析・提案 API
// ============================================================

// メニュー提案（1ヶ月未提供アラート + 提案リスト）
app.get('/api/suggest', async (c) => {
  const { DB } = c.env
  const chiefPresent = c.req.query('chief') !== 'false'
  const targetDate = c.req.query('date') || new Date().toISOString().slice(0, 10)

  // 提案対象: アクティブなメインメニュー（責任者フィルタ）
  const mainMenus = await DB.prepare(`
    SELECT 
      m.id, m.name, m.requires_chief, m.notes,
      MAX(dr.record_date) as last_served_date,
      COUNT(dmi.id) as total_served,
      CAST(julianday(?) - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id AND dmi.item_type = 'main'
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id
    WHERE m.is_active = 1 AND m.category = 'main'
      AND (m.requires_chief = 0 OR ? = 1)
    GROUP BY m.id
    ORDER BY 
      CASE WHEN MAX(dr.record_date) IS NULL THEN 0 ELSE 1 END ASC,
      days_since_last DESC
  `).bind(targetDate, chiefPresent ? 1 : 0).all()

  const results = mainMenus.results as any[]

  // アラート：1ヶ月以上未提供
  const alerts = results.filter(m => !m.last_served_date || m.days_since_last >= 30)
  // 提案：未提供期間が長い順トップ10
  const suggestions = results.slice(0, 10)

  // 副菜も同様に
  const sideMenus = await DB.prepare(`
    SELECT 
      m.id, m.name, m.requires_chief, m.notes,
      MAX(dr.record_date) as last_served_date,
      COUNT(dmi.id) as total_served,
      CAST(julianday(?) - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id AND dmi.item_type = 'side'
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id
    WHERE m.is_active = 1 AND m.category = 'side'
    GROUP BY m.id
    ORDER BY 
      CASE WHEN MAX(dr.record_date) IS NULL THEN 0 ELSE 1 END ASC,
      days_since_last DESC
  `).bind(targetDate).all()

  const sideResults = sideMenus.results as any[]
  const sideAlerts = sideResults.filter(m => !m.last_served_date || m.days_since_last >= 30)
  const sideSuggestions = sideResults.slice(0, 5)

  return c.json({
    success: true,
    data: {
      chief_present: chiefPresent,
      target_date: targetDate,
      main: { alerts, suggestions },
      side: { alerts: sideAlerts, suggestions: sideSuggestions }
    }
  })
})

// 頻度統計（過去N日間）
app.get('/api/stats', async (c) => {
  const { DB } = c.env
  const days = parseInt(c.req.query('days') || '90')

  const stats = await DB.prepare(`
    SELECT 
      m.id, m.name, m.category, m.requires_chief,
      COUNT(dmi.id) as served_count,
      MAX(dr.record_date) as last_served_date,
      MIN(dr.record_date) as first_served_date,
      CAST(julianday('now') - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id 
      AND dr.record_date >= date('now', ? || ' days')
    WHERE m.is_active = 1
    GROUP BY m.id
    ORDER BY m.category, served_count DESC
  `).bind(-days).all()

  return c.json({ success: true, data: stats.results, period_days: days })
})

// ============================================================
// フロントエンド配信
// ============================================================
app.get('/', (c) => {
  return c.html(getHTML())
})

function getHTML(): string {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
  <title>🍱 お弁当メニュー管理</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <script src="https://cdn.tailwindcss.com"></script>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.4.0/css/all.min.css">
  <style>
    body { font-family: 'Hiragino Sans', 'Noto Sans JP', sans-serif; }
    .tab-active { border-bottom: 3px solid #f97316; color: #f97316; font-weight: 700; }
    .tab-btn { transition: all 0.2s; }
    .page { display: none; }
    .page.active { display: block; }
    .alert-row { background: #fff7ed; border-left: 4px solid #f97316; }
    .never-served { background: #fef2f2; border-left: 4px solid #ef4444; }
    .badge-chief { background: #fee2e2; color: #dc2626; font-size: 0.65rem; padding: 1px 5px; border-radius: 9999px; }
    .badge-ok { background: #dcfce7; color: #16a34a; font-size: 0.65rem; padding: 1px 5px; border-radius: 9999px; }
    .fade-in { animation: fadeIn 0.3s ease; }
    @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    .spinner { border: 3px solid #f3f3f3; border-top: 3px solid #f97316; border-radius: 50%; width: 24px; height: 24px; animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .btn-primary { background: #f97316; color: white; }
    .btn-primary:hover { background: #ea6c0a; }
    .btn-danger { background: #ef4444; color: white; }
    .btn-danger:hover { background: #dc2626; }
    input[type="date"]::-webkit-calendar-picker-indicator { cursor: pointer; }
    .menu-chip { display: inline-flex; align-items: center; background: #fff7ed; border: 1px solid #fed7aa; border-radius: 6px; padding: 4px 10px; margin: 2px; font-size: 0.85rem; cursor: pointer; transition: all 0.15s; }
    .menu-chip.selected { background: #f97316; border-color: #f97316; color: white; }
    .menu-chip:hover { border-color: #f97316; }
    .side-chip { background: #f0fdf4; border-color: #bbf7d0; }
    .side-chip.selected { background: #16a34a; border-color: #16a34a; color: white; }
    .side-chip:hover { border-color: #16a34a; }
    ::-webkit-scrollbar { width: 4px; } ::-webkit-scrollbar-track { background: #f1f1f1; } ::-webkit-scrollbar-thumb { background: #ccc; border-radius: 4px; }
  </style>
</head>
<body class="bg-gray-50 min-h-screen">

<!-- ヘッダー -->
<header class="bg-orange-500 text-white shadow-md sticky top-0 z-50">
  <div class="max-w-2xl mx-auto px-4 py-3 flex items-center justify-between">
    <h1 class="text-lg font-bold flex items-center gap-2">
      <i class="fas fa-box-open"></i> お弁当メニュー管理
    </h1>
    <div id="today-date" class="text-sm opacity-90"></div>
  </div>
</header>

<!-- タブナビゲーション -->
<nav class="bg-white border-b sticky top-14 z-40 shadow-sm">
  <div class="max-w-2xl mx-auto flex">
    <button class="tab-btn tab-active flex-1 py-3 text-sm flex flex-col items-center gap-1" onclick="showPage('record')">
      <i class="fas fa-calendar-day"></i><span>今日の記録</span>
    </button>
    <button class="tab-btn flex-1 py-3 text-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('suggest')">
      <i class="fas fa-lightbulb"></i><span>提案</span>
    </button>
    <button class="tab-btn flex-1 py-3 text-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('history')">
      <i class="fas fa-history"></i><span>履歴</span>
    </button>
    <button class="tab-btn flex-1 py-3 text-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('menus')">
      <i class="fas fa-utensils"></i><span>メニュー</span>
    </button>
    <button class="tab-btn flex-1 py-3 text-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('stats')">
      <i class="fas fa-chart-bar"></i><span>統計</span>
    </button>
  </div>
</nav>

<main class="max-w-2xl mx-auto pb-20">

<!-- ========== 今日の記録ページ ========== -->
<div id="page-record" class="page active px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 flex items-center gap-2">
      <i class="fas fa-calendar-day text-orange-500"></i> 日次メニュー記録
    </h2>

    <!-- 日付選択 -->
    <div class="mb-4">
      <label class="block text-xs text-gray-500 mb-1">提供日</label>
      <input type="date" id="rec-date" class="w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-orange-300">
    </div>

    <!-- 責任者在席 -->
    <div class="mb-4 flex items-center gap-3">
      <label class="text-sm font-medium text-gray-700">責任者（調理長）</label>
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" id="rec-chief" class="w-4 h-4 accent-orange-500" checked>
        <span class="text-sm">在席</span>
      </label>
    </div>

    <!-- メインメニュー選択 -->
    <div class="mb-4">
      <div class="flex items-center justify-between mb-2">
        <label class="text-sm font-medium text-gray-700">🍱 メインメニュー</label>
        <span id="main-selected-count" class="text-xs text-orange-500 font-medium"></span>
      </div>
      <div id="main-menu-chips" class="flex flex-wrap gap-1">
        <div class="spinner mx-auto my-2"></div>
      </div>
    </div>

    <!-- 副菜選択 -->
    <div class="mb-4">
      <div class="flex items-center justify-between mb-2">
        <label class="text-sm font-medium text-gray-700">🥗 副菜（0〜2品）</label>
        <span id="side-selected-count" class="text-xs text-green-600 font-medium"></span>
      </div>
      <div id="side-menu-chips" class="flex flex-wrap gap-1">
        <div class="spinner mx-auto my-2"></div>
      </div>
    </div>

    <!-- 備考 -->
    <div class="mb-4">
      <label class="block text-xs text-gray-500 mb-1">メモ（任意）</label>
      <textarea id="rec-notes" rows="2" placeholder="特記事項など..." class="w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-orange-300 resize-none"></textarea>
    </div>

    <button onclick="saveRecord()" class="w-full btn-primary rounded-xl py-3 font-bold text-base shadow-sm transition-all active:scale-95">
      <i class="fas fa-save mr-2"></i>記録を保存
    </button>
  </div>

  <!-- 今日の記録プレビュー -->
  <div id="today-preview" class="bg-white rounded-xl shadow-sm p-4 hidden">
    <h3 class="font-bold text-gray-600 text-sm mb-2 flex items-center gap-2">
      <i class="fas fa-check-circle text-green-500"></i> 保存済みの記録
    </h3>
    <div id="today-preview-content"></div>
  </div>
</div>

<!-- ========== 提案ページ ========== -->
<div id="page-suggest" class="page px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 flex items-center gap-2">
      <i class="fas fa-lightbulb text-orange-500"></i> メニュー提案
    </h2>

    <!-- 責任者在席設定 -->
    <div class="flex items-center gap-3 mb-4 p-3 bg-orange-50 rounded-lg">
      <i class="fas fa-user-tie text-orange-400"></i>
      <label class="text-sm font-medium text-gray-700 flex-1">責任者（調理長）が在席する</label>
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" id="sug-chief" class="w-4 h-4 accent-orange-500" checked onchange="loadSuggestions()">
        <span class="text-sm" id="sug-chief-label">在席</span>
      </label>
    </div>

    <button onclick="loadSuggestions()" class="w-full btn-primary rounded-xl py-2.5 font-bold text-sm mb-4 transition-all active:scale-95">
      <i class="fas fa-sync-alt mr-2"></i>提案を更新
    </button>

    <div id="suggest-content">
      <div class="flex justify-center py-6"><div class="spinner"></div></div>
    </div>
  </div>
</div>

<!-- ========== 履歴ページ ========== -->
<div id="page-history" class="page px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 flex items-center gap-2">
      <i class="fas fa-history text-orange-500"></i> 提供履歴
    </h2>
    <div id="history-content">
      <div class="flex justify-center py-6"><div class="spinner"></div></div>
    </div>
  </div>
</div>

<!-- ========== メニュー管理ページ ========== -->
<div id="page-menus" class="page px-4 pt-4 fade-in">
  <div class="flex gap-2 mb-4">
    <button onclick="showMenuTab('main')" id="menu-tab-main" class="flex-1 btn-primary rounded-xl py-2 text-sm font-bold">メインメニュー</button>
    <button onclick="showMenuTab('side')" id="menu-tab-side" class="flex-1 bg-green-600 text-white rounded-xl py-2 text-sm font-bold opacity-50">副菜</button>
  </div>

  <!-- メニュー追加フォーム -->
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h3 class="font-bold text-gray-700 text-sm mb-3 flex items-center gap-2">
      <i class="fas fa-plus-circle text-orange-500"></i> 新しいメニューを追加
    </h3>
    <input type="text" id="new-menu-name" placeholder="メニュー名" class="w-full border rounded-lg px-3 py-2 text-sm mb-2 focus:outline-none focus:ring-2 focus:ring-orange-300">
    <div class="flex items-center gap-3 mb-2">
      <label class="flex items-center gap-2 cursor-pointer text-sm">
        <input type="checkbox" id="new-menu-chief" class="w-4 h-4 accent-red-500">
        <span class="text-red-600 font-medium">責任者必須</span>
      </label>
    </div>
    <input type="text" id="new-menu-notes" placeholder="備考（任意）" class="w-full border rounded-lg px-3 py-2 text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-orange-300">
    <button onclick="addMenu()" class="w-full btn-primary rounded-xl py-2.5 font-bold text-sm transition-all active:scale-95">
      <i class="fas fa-plus mr-2"></i>追加する
    </button>
  </div>

  <!-- メニュー一覧 -->
  <div class="bg-white rounded-xl shadow-sm p-4">
    <div class="flex items-center justify-between mb-3">
      <h3 class="font-bold text-gray-700 text-sm" id="menu-list-title">メインメニュー一覧</h3>
      <span id="menu-count" class="text-xs text-gray-400"></span>
    </div>
    <div id="menu-list-content">
      <div class="flex justify-center py-6"><div class="spinner"></div></div>
    </div>
  </div>
</div>

<!-- ========== 統計ページ ========== -->
<div id="page-stats" class="page px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 flex items-center gap-2">
      <i class="fas fa-chart-bar text-orange-500"></i> 提供頻度統計
    </h2>
    <div class="flex gap-2 mb-4">
      <button onclick="loadStats(30)" class="flex-1 bg-orange-100 text-orange-700 rounded-lg py-2 text-xs font-bold">30日</button>
      <button onclick="loadStats(60)" class="flex-1 bg-gray-100 text-gray-600 rounded-lg py-2 text-xs font-bold">60日</button>
      <button onclick="loadStats(90)" class="flex-1 bg-gray-100 text-gray-600 rounded-lg py-2 text-xs font-bold">90日</button>
    </div>
    <div id="stats-content">
      <div class="flex justify-center py-6"><div class="spinner"></div></div>
    </div>
  </div>
</div>

</main>

<!-- トースト通知 -->
<div id="toast" class="fixed bottom-6 left-1/2 -translate-x-1/2 bg-gray-800 text-white px-5 py-3 rounded-xl text-sm shadow-lg z-50 hidden transition-all"></div>

<!-- メニュー編集モーダル -->
<div id="edit-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center px-4">
  <div class="bg-white rounded-2xl p-5 w-full max-w-sm">
    <h3 class="font-bold text-gray-700 mb-4">メニューを編集</h3>
    <input type="hidden" id="edit-menu-id">
    <input type="text" id="edit-menu-name" class="w-full border rounded-lg px-3 py-2 text-sm mb-2 focus:outline-none focus:ring-2 focus:ring-orange-300" placeholder="メニュー名">
    <div class="flex items-center gap-3 mb-2">
      <label class="flex items-center gap-2 cursor-pointer text-sm">
        <input type="checkbox" id="edit-menu-chief" class="w-4 h-4 accent-red-500">
        <span class="text-red-600 font-medium">責任者必須</span>
      </label>
    </div>
    <input type="text" id="edit-menu-notes" placeholder="備考（任意）" class="w-full border rounded-lg px-3 py-2 text-sm mb-4 focus:outline-none focus:ring-2 focus:ring-orange-300">
    <div class="flex gap-2">
      <button onclick="closeEditModal()" class="flex-1 bg-gray-100 text-gray-700 rounded-xl py-2.5 font-bold text-sm">キャンセル</button>
      <button onclick="saveEditMenu()" class="flex-1 btn-primary rounded-xl py-2.5 font-bold text-sm">保存</button>
    </div>
  </div>
</div>

<script>
// ===== グローバル状態 =====
let allMainMenus = [];
let allSideMenus = [];
let selectedMainIds = new Set();
let selectedSideIds = new Set();
let currentMenuTab = 'main';
let currentStatsDays = 30;

// ===== 初期化 =====
document.addEventListener('DOMContentLoaded', async () => {
  const today = new Date().toISOString().slice(0, 10);
  document.getElementById('today-date').textContent = formatDateJP(today);
  document.getElementById('rec-date').value = today;
  await loadMenus();
  await loadTodayRecord(today);
  loadSuggestions();
});

// ===== ページ切替 =====
function showPage(name) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('tab-active'));
  document.getElementById('page-' + name).classList.add('active');
  document.getElementById('page-' + name).classList.add('fade-in');
  event.currentTarget.classList.add('tab-active');
  event.currentTarget.querySelectorAll('span,i').forEach(el => {});

  if (name === 'history') loadHistory();
  if (name === 'menus') loadMenuList();
  if (name === 'stats') loadStats(currentStatsDays);
}

// ===== メニューチップ読み込み =====
async function loadMenus() {
  const res = await fetch('/api/menus?active=true');
  const json = await res.json();
  const menus = json.data;

  allMainMenus = menus.filter(m => m.category === 'main');
  allSideMenus = menus.filter(m => m.category === 'side');

  renderMainChips();
  renderSideChips();
}

function renderMainChips() {
  const container = document.getElementById('main-menu-chips');
  const chiefPresent = document.getElementById('rec-chief').checked;
  container.innerHTML = '';
  allMainMenus.forEach(m => {
    if (!chiefPresent && m.requires_chief) return;
    const chip = document.createElement('div');
    chip.className = 'menu-chip' + (selectedMainIds.has(m.id) ? ' selected' : '');
    chip.dataset.id = m.id;
    chip.innerHTML = (m.requires_chief ? '<i class="fas fa-star mr-1 text-xs opacity-70"></i>' : '') + m.name;
    chip.onclick = () => toggleMain(m.id, chip);
    container.appendChild(chip);
  });
  updateSelectedCount();
}

function renderSideChips() {
  const container = document.getElementById('side-menu-chips');
  container.innerHTML = '';
  allSideMenus.forEach(m => {
    const chip = document.createElement('div');
    chip.className = 'menu-chip side-chip' + (selectedSideIds.has(m.id) ? ' selected' : '');
    chip.dataset.id = m.id;
    chip.textContent = m.name;
    chip.onclick = () => toggleSide(m.id, chip);
    container.appendChild(chip);
  });
  const noneChip = document.createElement('div');
  noneChip.className = 'menu-chip side-chip text-gray-400';
  noneChip.textContent = '副菜なし（選択なし）';
  noneChip.style.cursor = 'default';
  container.prepend(noneChip);
  updateSelectedCount();
}

function toggleMain(id, el) {
  if (selectedMainIds.has(id)) { selectedMainIds.delete(id); el.classList.remove('selected'); }
  else { selectedMainIds.add(id); el.classList.add('selected'); }
  updateSelectedCount();
}

function toggleSide(id, el) {
  if (selectedSideIds.has(id)) { selectedSideIds.delete(id); el.classList.remove('selected'); }
  else {
    if (selectedSideIds.size >= 2) { showToast('副菜は最大2品まで選択できます', 'warn'); return; }
    selectedSideIds.add(id); el.classList.add('selected');
  }
  updateSelectedCount();
}

function updateSelectedCount() {
  document.getElementById('main-selected-count').textContent = selectedMainIds.size > 0 ? selectedMainIds.size + '品選択中' : '';
  document.getElementById('side-selected-count').textContent = selectedSideIds.size > 0 ? selectedSideIds.size + '品選択中' : '';
}

// 責任者チェック変更時にチップを更新
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('rec-chief').addEventListener('change', () => {
    selectedMainIds.clear();
    renderMainChips();
  });
});

// ===== 今日の記録を読み込む =====
async function loadTodayRecord(date) {
  try {
    const res = await fetch('/api/records/date/' + date);
    const json = await res.json();
    if (json.data) {
      const record = json.data;
      document.getElementById('rec-chief').checked = record.chief_present == 1;
      document.getElementById('rec-notes').value = record.notes || '';
      selectedMainIds = new Set(record.items.filter(i => i.item_type === 'main').map(i => i.menu_id));
      selectedSideIds = new Set(record.items.filter(i => i.item_type === 'side').map(i => i.menu_id));
      renderMainChips();
      renderSideChips();
      showTodayPreview(record);
    }
  } catch(e) {}
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('rec-date').addEventListener('change', (e) => {
    selectedMainIds.clear();
    selectedSideIds.clear();
    renderMainChips();
    renderSideChips();
    document.getElementById('today-preview').classList.add('hidden');
    loadTodayRecord(e.target.value);
  });
});

function showTodayPreview(record) {
  const mains = record.items.filter(i => i.item_type === 'main').map(i => i.name);
  const sides = record.items.filter(i => i.item_type === 'side').map(i => i.name);
  const preview = document.getElementById('today-preview');
  const content = document.getElementById('today-preview-content');
  content.innerHTML = \`
    <div class="text-sm text-gray-600 space-y-1">
      <div><span class="font-medium">メイン：</span>\${mains.length ? mains.join('、') : '未登録'}</div>
      <div><span class="font-medium">副菜：</span>\${sides.length ? sides.join('、') : 'なし'}</div>
      <div><span class="font-medium">責任者：</span>\${record.chief_present ? '在席' : '不在'}</div>
      \${record.notes ? \`<div><span class="font-medium">メモ：</span>\${record.notes}</div>\` : ''}
    </div>
  \`;
  preview.classList.remove('hidden');
}

// ===== 記録を保存 =====
async function saveRecord() {
  const date = document.getElementById('rec-date').value;
  const chiefPresent = document.getElementById('rec-chief').checked;
  const notes = document.getElementById('rec-notes').value;

  if (!date) { showToast('日付を選択してください', 'error'); return; }
  if (selectedMainIds.size === 0) { showToast('メインメニューを1品以上選択してください', 'error'); return; }

  const btn = event.currentTarget;
  btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>保存中...';

  try {
    const res = await fetch('/api/records', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record_date: date,
        chief_present: chiefPresent,
        notes,
        main_menu_ids: Array.from(selectedMainIds),
        side_menu_ids: Array.from(selectedSideIds)
      })
    });
    const json = await res.json();
    if (json.success) {
      showToast('✅ 記録を保存しました！', 'success');
      await loadTodayRecord(date);
    } else {
      showToast('保存に失敗しました', 'error');
    }
  } catch(e) {
    showToast('通信エラーが発生しました', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-save mr-2"></i>記録を保存';
  }
}

// ===== 提案を読み込む =====
async function loadSuggestions() {
  const chiefPresent = document.getElementById('sug-chief').checked;
  document.getElementById('sug-chief-label').textContent = chiefPresent ? '在席' : '不在';
  const container = document.getElementById('suggest-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';

  try {
    const today = new Date().toISOString().slice(0, 10);
    const res = await fetch(\`/api/suggest?chief=\${chiefPresent}&date=\${today}\`);
    const json = await res.json();
    const data = json.data;

    let html = '';

    // メインアラート（1ヶ月以上未提供）
    if (data.main.alerts.length > 0) {
      html += \`<div class="mb-4">
        <div class="flex items-center gap-2 mb-2">
          <span class="text-red-500 font-bold text-sm">⚠️ 1ヶ月以上提供していないメインメニュー</span>
          <span class="bg-red-100 text-red-600 text-xs px-2 py-0.5 rounded-full font-bold">\${data.main.alerts.length}品</span>
        </div>
        <div class="space-y-1">\`;
      data.main.alerts.forEach(m => {
        const label = m.last_served_date
          ? \`最終：\${formatDateJP(m.last_served_date)}（\${m.days_since_last}日前）\`
          : '未提供';
        html += \`<div class="\${m.last_served_date ? 'alert-row' : 'never-served'} rounded-lg px-3 py-2 flex justify-between items-center">
          <div class="flex items-center gap-2">
            <span class="text-sm font-medium">\${m.name}</span>
            \${m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : ''}
          </div>
          <span class="text-xs text-gray-500">\${label}</span>
        </div>\`;
      });
      html += '</div></div>';
    }

    // メイン提案トップ10
    html += \`<div class="mb-4">
      <div class="flex items-center gap-2 mb-2">
        <span class="font-bold text-sm text-gray-700">💡 おすすめメインメニュー（提供間隔順）</span>
      </div>
      <div class="space-y-1">\`;
    data.main.suggestions.forEach((m, i) => {
      const label = m.last_served_date
        ? \`\${m.days_since_last}日前\`
        : '初回提供チャンス！';
      const bg = i < 3 ? 'bg-orange-50 border border-orange-200' : 'bg-gray-50';
      html += \`<div class="\${bg} rounded-lg px-3 py-2 flex justify-between items-center">
        <div class="flex items-center gap-2">
          <span class="text-orange-400 font-bold text-xs w-5">\${i+1}</span>
          <span class="text-sm font-medium">\${m.name}</span>
          \${m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : '<span class="badge-ok">誰でも可</span>'}
        </div>
        <span class="text-xs text-gray-500">\${label}</span>
      </div>\`;
    });
    html += '</div></div>';

    // 副菜アラート
    if (data.side.alerts.length > 0) {
      html += \`<div class="mb-4">
        <div class="flex items-center gap-2 mb-2">
          <span class="text-green-700 font-bold text-sm">🥗 1ヶ月以上提供していない副菜</span>
          <span class="bg-green-100 text-green-700 text-xs px-2 py-0.5 rounded-full font-bold">\${data.side.alerts.length}品</span>
        </div>
        <div class="space-y-1">\`;
      data.side.alerts.forEach(m => {
        const label = m.last_served_date
          ? \`\${m.days_since_last}日前\`
          : '未提供';
        html += \`<div class="bg-green-50 border border-green-200 rounded-lg px-3 py-2 flex justify-between items-center">
          <span class="text-sm font-medium">\${m.name}</span>
          <span class="text-xs text-gray-500">\${label}</span>
        </div>\`;
      });
      html += '</div></div>';
    }

    // 副菜提案
    html += \`<div class="mb-2">
      <div class="flex items-center gap-2 mb-2">
        <span class="font-bold text-sm text-gray-700">🥗 副菜おすすめ（提供間隔順）</span>
      </div>
      <div class="space-y-1">\`;
    data.side.suggestions.forEach((m, i) => {
      const label = m.last_served_date ? \`\${m.days_since_last}日前\` : '初回提供チャンス！';
      const bg = i < 2 ? 'bg-green-50 border border-green-200' : 'bg-gray-50';
      html += \`<div class="\${bg} rounded-lg px-3 py-2 flex justify-between items-center">
        <div class="flex items-center gap-2">
          <span class="text-green-500 font-bold text-xs w-5">\${i+1}</span>
          <span class="text-sm font-medium">\${m.name}</span>
        </div>
        <span class="text-xs text-gray-500">\${label}</span>
      </div>\`;
    });
    html += '</div></div>';

    if (!chiefPresent) {
      html = '<div class="bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mb-3 text-xs text-yellow-700"><i class="fas fa-info-circle mr-1"></i>責任者不在モード：責任者必須メニューを除外して提案しています</div>' + html;
    }

    container.innerHTML = html;
  } catch(e) {
    container.innerHTML = '<p class="text-red-400 text-sm text-center py-4">読み込みに失敗しました</p>';
  }
}

// ===== 履歴を読み込む =====
async function loadHistory() {
  const container = document.getElementById('history-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  try {
    const res = await fetch('/api/records?limit=30');
    const json = await res.json();
    if (!json.data.length) {
      container.innerHTML = '<p class="text-gray-400 text-sm text-center py-4">記録がまだありません</p>';
      return;
    }
    let html = '<div class="space-y-2">';
    json.data.forEach(r => {
      const mains = r.main_menus ? r.main_menus.split(',').filter(Boolean) : [];
      const sides = r.side_menus ? r.side_menus.split(',').filter(Boolean) : [];
      html += \`<div class="border rounded-lg p-3">
        <div class="flex items-center justify-between mb-1">
          <span class="font-medium text-sm text-gray-700">\${formatDateJP(r.record_date)}</span>
          <div class="flex items-center gap-2">
            <span class="text-xs \${r.chief_present ? 'text-green-600' : 'text-red-400'}">\${r.chief_present ? '責任者在席' : '責任者不在'}</span>
            <button onclick="deleteRecord(\${r.id}, '\${r.record_date}')" class="text-gray-300 hover:text-red-400 text-xs transition-colors"><i class="fas fa-trash"></i></button>
          </div>
        </div>
        <div class="text-xs text-gray-600">
          <span class="font-medium">メイン：</span>\${mains.length ? mains.join('、') : '―'}
        </div>
        \${sides.length ? \`<div class="text-xs text-gray-500"><span class="font-medium">副菜：</span>\${sides.join('、')}</div>\` : ''}
        \${r.notes ? \`<div class="text-xs text-gray-400 mt-1"><i class="fas fa-comment-alt mr-1"></i>\${r.notes}</div>\` : ''}
      </div>\`;
    });
    html += '</div>';
    container.innerHTML = html;
  } catch(e) {
    container.innerHTML = '<p class="text-red-400 text-sm text-center py-4">読み込みに失敗しました</p>';
  }
}

async function deleteRecord(id, date) {
  if (!confirm(formatDateJP(date) + 'の記録を削除しますか？')) return;
  await fetch('/api/records/' + id, { method: 'DELETE' });
  showToast('削除しました', 'success');
  loadHistory();
}

// ===== メニュー管理 =====
function showMenuTab(tab) {
  currentMenuTab = tab;
  document.getElementById('menu-tab-main').className = 'flex-1 rounded-xl py-2 text-sm font-bold ' + (tab === 'main' ? 'btn-primary' : 'bg-gray-100 text-gray-500');
  document.getElementById('menu-tab-side').className = 'flex-1 rounded-xl py-2 text-sm font-bold ' + (tab === 'side' ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-500');
  document.getElementById('new-menu-chief').closest('.flex').style.display = tab === 'main' ? '' : 'none';
  loadMenuList();
}

async function loadMenuList() {
  const container = document.getElementById('menu-list-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  const res = await fetch('/api/menus?category=' + currentMenuTab + '&active=false');
  const json = await res.json();
  const menus = json.data;
  document.getElementById('menu-list-title').textContent = currentMenuTab === 'main' ? 'メインメニュー一覧' : '副菜一覧';
  document.getElementById('menu-count').textContent = menus.filter(m => m.is_active).length + '品（有効）';

  if (!menus.length) {
    container.innerHTML = '<p class="text-gray-400 text-sm text-center py-4">メニューがありません</p>';
    return;
  }

  let html = '<div class="space-y-2">';
  menus.forEach(m => {
    const lastServed = m.last_served_date ? formatDateJP(m.last_served_date) : '未提供';
    const daysLabel = m.days_since_last != null ? \`\${m.days_since_last}日前\` : '';
    html += \`<div class="flex items-center gap-2 py-2 border-b last:border-0 \${!m.is_active ? 'opacity-40' : ''}">
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-1.5 flex-wrap">
          <span class="text-sm font-medium truncate">\${m.name}</span>
          \${m.requires_chief ? '<span class="badge-chief flex-shrink-0">責任者必須</span>' : ''}
          \${!m.is_active ? '<span class="text-xs text-gray-400">(無効)</span>' : ''}
        </div>
        <div class="text-xs text-gray-400 mt-0.5">
          最終：\${lastServed} \${daysLabel ? '(' + daysLabel + ')' : ''}
          \${m.total_served ? '・計' + m.total_served + '回' : ''}
        </div>
      </div>
      <div class="flex gap-1 flex-shrink-0">
        <button onclick='openEditModal(\${JSON.stringify(m)})' class="w-8 h-8 bg-gray-100 rounded-lg flex items-center justify-center text-gray-500 hover:bg-orange-100 hover:text-orange-500 transition-colors">
          <i class="fas fa-edit text-xs"></i>
        </button>
        <button onclick="toggleMenuActive(\${m.id}, \${m.is_active})" class="w-8 h-8 \${m.is_active ? 'bg-gray-100 hover:bg-red-100 hover:text-red-400' : 'bg-green-50 hover:bg-green-100 hover:text-green-500'} rounded-lg flex items-center justify-center text-gray-400 transition-colors">
          <i class="fas \${m.is_active ? 'fa-eye-slash' : 'fa-eye'} text-xs"></i>
        </button>
      </div>
    </div>\`;
  });
  html += '</div>';
  container.innerHTML = html;
}

async function addMenu() {
  const name = document.getElementById('new-menu-name').value.trim();
  const requiresChief = document.getElementById('new-menu-chief').checked;
  const notes = document.getElementById('new-menu-notes').value.trim();
  if (!name) { showToast('メニュー名を入力してください', 'error'); return; }

  await fetch('/api/menus', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, category: currentMenuTab, requires_chief: requiresChief, notes })
  });

  document.getElementById('new-menu-name').value = '';
  document.getElementById('new-menu-chief').checked = false;
  document.getElementById('new-menu-notes').value = '';
  showToast('✅ ' + name + ' を追加しました', 'success');
  await loadMenuList();
  await loadMenus(); // チップも更新
}

async function toggleMenuActive(id, currentActive) {
  // is_activeだけ送れば、バックエンドが既存データをベースに部分更新する
  await fetch('/api/menus/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: currentActive ? 0 : 1 })
  });
  showToast(currentActive ? '非表示にしました' : '有効にしました', 'success');
  await loadMenuList();
  await loadMenus();
}

function openEditModal(menu) {
  document.getElementById('edit-menu-id').value = menu.id;
  document.getElementById('edit-menu-name').value = menu.name;
  document.getElementById('edit-menu-chief').checked = menu.requires_chief == 1;
  document.getElementById('edit-menu-notes').value = menu.notes || '';
  document.getElementById('edit-modal').classList.remove('hidden');
}

function closeEditModal() {
  document.getElementById('edit-modal').classList.add('hidden');
}

async function saveEditMenu() {
  const id = document.getElementById('edit-menu-id').value;
  const name = document.getElementById('edit-menu-name').value.trim();
  const requiresChief = document.getElementById('edit-menu-chief').checked;
  const notes = document.getElementById('edit-menu-notes').value.trim();
  if (!name) { showToast('メニュー名を入力してください', 'error'); return; }

  // name / requires_chief / notes だけ送る（categoryやis_activeはバックエンドが既存値を維持）
  await fetch('/api/menus/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, requires_chief: requiresChief, notes })
  });

  closeEditModal();
  showToast('✅ 更新しました', 'success');
  await loadMenuList();
  await loadMenus(); // チップも即時更新 → 今日の記録・提案にも反映
}

// ===== 統計 =====
async function loadStats(days) {
  currentStatsDays = days;
  document.querySelectorAll('#page-stats .flex.gap-2 button').forEach((b, i) => {
    b.className = 'flex-1 rounded-lg py-2 text-xs font-bold ' + ([30,60,90][i] === days ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-600');
  });
  const container = document.getElementById('stats-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';

  try {
    const res = await fetch('/api/stats?days=' + days);
    const json = await res.json();
    const data = json.data;

    const mains = data.filter(m => m.category === 'main').sort((a,b) => b.served_count - a.served_count);
    const sides = data.filter(m => m.category === 'side').sort((a,b) => b.served_count - a.served_count);

    const maxMainCount = mains.length ? Math.max(...mains.map(m => m.served_count), 1) : 1;

    let html = \`<p class="text-xs text-gray-400 mb-3">過去\${days}日間の集計</p>\`;

    html += '<h3 class="font-bold text-gray-700 text-sm mb-2">🍱 メインメニュー</h3>';
    html += '<div class="space-y-2 mb-5">';
    mains.forEach(m => {
      const pct = Math.round((m.served_count / maxMainCount) * 100);
      const alert = m.days_since_last >= 30 || !m.last_served_date;
      html += \`<div>
        <div class="flex justify-between items-center mb-0.5">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="text-xs truncate font-medium \${alert ? 'text-red-500' : 'text-gray-700'}">\${m.name}</span>
            \${m.requires_chief ? '<span class="badge-chief flex-shrink-0">責任者必須</span>' : ''}
            \${alert ? '<span class="text-red-400 text-xs flex-shrink-0">⚠️1ヶ月超</span>' : ''}
          </div>
          <span class="text-xs text-gray-500 flex-shrink-0 ml-2">\${m.served_count}回</span>
        </div>
        <div class="h-2 bg-gray-100 rounded-full overflow-hidden">
          <div class="h-full rounded-full \${alert ? 'bg-red-200' : 'bg-orange-400'} transition-all" style="width:\${pct}%"></div>
        </div>
      </div>\`;
    });
    html += '</div>';

    const maxSideCount = sides.length ? Math.max(...sides.map(m => m.served_count), 1) : 1;
    html += '<h3 class="font-bold text-gray-700 text-sm mb-2">🥗 副菜</h3>';
    html += '<div class="space-y-2">';
    sides.forEach(m => {
      const pct = Math.round((m.served_count / maxSideCount) * 100);
      const alert = m.days_since_last >= 30 || !m.last_served_date;
      html += \`<div>
        <div class="flex justify-between items-center mb-0.5">
          <span class="text-xs truncate font-medium \${alert ? 'text-red-500' : 'text-gray-700'}">\${m.name}</span>
          <span class="text-xs text-gray-500 ml-2">\${m.served_count}回</span>
        </div>
        <div class="h-2 bg-gray-100 rounded-full overflow-hidden">
          <div class="h-full rounded-full \${alert ? 'bg-red-200' : 'bg-green-400'} transition-all" style="width:\${pct}%"></div>
        </div>
      </div>\`;
    });
    html += '</div>';

    container.innerHTML = html;
  } catch(e) {
    container.innerHTML = '<p class="text-red-400 text-sm text-center py-4">読み込みに失敗しました</p>';
  }
}

// ===== ユーティリティ =====
function formatDateJP(dateStr) {
  if (!dateStr) return '―';
  const d = new Date(dateStr + 'T00:00:00');
  const days = ['日','月','火','水','木','金','土'];
  return \`\${d.getFullYear()}年\${d.getMonth()+1}月\${d.getDate()}日(\${days[d.getDay()]})\`;
}

function showToast(msg, type = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 px-5 py-3 rounded-xl text-sm shadow-lg z-50 transition-all ' +
    (type === 'error' ? 'bg-red-500 text-white' : type === 'warn' ? 'bg-yellow-500 text-white' : 'bg-gray-800 text-white');
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 2800);
}
</script>
</body>
</html>`
}

export default app
