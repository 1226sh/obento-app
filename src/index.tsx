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
  const category = c.req.query('category')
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
  query += ` GROUP BY m.id ORDER BY m.sort_order ASC, m.id ASC`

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

// メニュー追加（重複チェック付き）
app.post('/api/menus', async (c) => {
  const { DB } = c.env
  const body = await c.req.json()
  const { name, category, requires_chief, notes } = body

  if (!name || !category) {
    return c.json({ success: false, error: 'name と category は必須です' }, 400)
  }

  // 同カテゴリ内の重複チェック（大文字小文字・全半角を正規化して比較）
  const existing = await DB.prepare(
    `SELECT id FROM menus WHERE category = ? AND name = ? AND is_active = 1`
  ).bind(category, name.trim()).first()
  if (existing) {
    return c.json({ success: false, error: `「${name}」はすでに登録されています` }, 409)
  }

  // sort_orderは現在の最大値+1
  const maxOrder = await DB.prepare(
    `SELECT COALESCE(MAX(sort_order), 0) as max_order FROM menus WHERE category = ?`
  ).bind(category).first() as any

  const result = await DB.prepare(`
    INSERT INTO menus (name, category, requires_chief, notes, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `).bind(name.trim(), category, requires_chief ? 1 : 0, notes || '', (maxOrder?.max_order ?? 0) + 1).run()

  return c.json({ success: true, id: result.meta.last_row_id })
})

// メニュー更新（部分更新対応）
app.put('/api/menus/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const body = await c.req.json()

  const existing = await DB.prepare(`SELECT * FROM menus WHERE id=?`).bind(id).first() as any
  if (!existing) return c.json({ success: false, error: 'Not found' }, 404)

  // 名前変更時の重複チェック
  if (body.name !== undefined && body.name.trim() !== existing.name) {
    const dup = await DB.prepare(
      `SELECT id FROM menus WHERE category = ? AND name = ? AND is_active = 1 AND id != ?`
    ).bind(existing.category, body.name.trim(), id).first()
    if (dup) {
      return c.json({ success: false, error: `「${body.name}」はすでに登録されています` }, 409)
    }
  }

  const name         = body.name         !== undefined ? body.name.trim()    : existing.name
  const category     = body.category     !== undefined ? body.category       : existing.category
  const requires_chief = body.requires_chief !== undefined ? body.requires_chief : existing.requires_chief
  const notes        = body.notes        !== undefined ? body.notes          : existing.notes
  const is_active    = body.is_active    !== undefined ? body.is_active      : existing.is_active
  const sort_order   = body.sort_order   !== undefined ? body.sort_order     : existing.sort_order

  await DB.prepare(`
    UPDATE menus SET name=?, category=?, requires_chief=?, notes=?, is_active=?, sort_order=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).bind(name, category, requires_chief ? 1 : 0, notes || '', is_active ? 1 : 0, sort_order, id).run()

  return c.json({ success: true })
})

// メニュー完全削除（物理削除）
app.delete('/api/menus/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  // daily_menu_itemsに記録があるか確認
  const used = await DB.prepare(`SELECT COUNT(*) as cnt FROM daily_menu_items WHERE menu_id=?`).bind(id).first() as any
  if (used?.cnt > 0) {
    // 過去記録があれば論理削除
    await DB.prepare(`UPDATE menus SET is_active=0, updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(id).run()
    return c.json({ success: true, type: 'deactivated' })
  }
  // 過去記録がなければ物理削除
  await DB.prepare(`DELETE FROM menus WHERE id=?`).bind(id).run()
  return c.json({ success: true, type: 'deleted' })
})

// 並び順変更API（上へ / 下へ）
app.post('/api/menus/:id/move', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const { direction } = await c.req.json() // 'up' | 'down'

  const current = await DB.prepare(`SELECT * FROM menus WHERE id=?`).bind(id).first() as any
  if (!current) return c.json({ success: false, error: 'Not found' }, 404)

  // 同カテゴリの隣のメニューを取得
  let neighbor: any
  if (direction === 'up') {
    neighbor = await DB.prepare(`
      SELECT * FROM menus WHERE category=? AND sort_order < ? ORDER BY sort_order DESC LIMIT 1
    `).bind(current.category, current.sort_order).first()
  } else {
    neighbor = await DB.prepare(`
      SELECT * FROM menus WHERE category=? AND sort_order > ? ORDER BY sort_order ASC LIMIT 1
    `).bind(current.category, current.sort_order).first()
  }

  if (!neighbor) return c.json({ success: false, error: 'これ以上移動できません' }, 400)

  // sort_orderを交換
  await DB.prepare(`UPDATE menus SET sort_order=? WHERE id=?`).bind(neighbor.sort_order, current.id).run()
  await DB.prepare(`UPDATE menus SET sort_order=? WHERE id=?`).bind(current.sort_order, neighbor.id).run()

  return c.json({ success: true })
})

// ============================================================
// 日次記録 API
// ============================================================

app.get('/api/records', async (c) => {
  const { DB } = c.env
  const limit = parseInt(c.req.query('limit') || '30')

  const records = await DB.prepare(`
    SELECT dr.*,
      GROUP_CONCAT(CASE WHEN dmi.item_type='main' THEN m.name END) as main_menus,
      GROUP_CONCAT(CASE WHEN dmi.item_type='side' THEN m.name END) as side_menus
    FROM daily_records dr
    LEFT JOIN daily_menu_items dmi ON dr.id = dmi.record_id
    LEFT JOIN menus m ON dmi.menu_id = m.id
    GROUP BY dr.id
    ORDER BY dr.record_date DESC
    LIMIT ?
  `).bind(limit).all()

  return c.json({ success: true, data: records.results })
})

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

app.post('/api/records', async (c) => {
  const { DB } = c.env
  const body = await c.req.json()
  const { record_date, chief_present, notes, main_menu_ids, side_menu_ids } = body

  if (!record_date) return c.json({ success: false, error: 'record_date は必須です' }, 400)

  const existing = await DB.prepare(`SELECT id FROM daily_records WHERE record_date=?`).bind(record_date).first() as any
  let recordId: number

  if (existing) {
    recordId = existing.id
    await DB.prepare(`UPDATE daily_records SET chief_present=?, notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(chief_present ? 1 : 0, notes || '', recordId).run()
    await DB.prepare(`DELETE FROM daily_menu_items WHERE record_id=?`).bind(recordId).run()
  } else {
    const result = await DB.prepare(`INSERT INTO daily_records (record_date, chief_present, notes) VALUES (?,?,?)`)
      .bind(record_date, chief_present ? 1 : 0, notes || '').run()
    recordId = result.meta.last_row_id as number
  }

  if (main_menu_ids?.length > 0) {
    for (let i = 0; i < main_menu_ids.length; i++) {
      await DB.prepare(`INSERT INTO daily_menu_items (record_id, menu_id, item_type, sort_order) VALUES (?,?,'main',?)`)
        .bind(recordId, main_menu_ids[i], i).run()
    }
  }
  if (side_menu_ids?.length > 0) {
    for (let i = 0; i < side_menu_ids.length; i++) {
      await DB.prepare(`INSERT INTO daily_menu_items (record_id, menu_id, item_type, sort_order) VALUES (?,?,'side',?)`)
        .bind(recordId, side_menu_ids[i], i).run()
    }
  }

  return c.json({ success: true, id: recordId })
})

app.delete('/api/records/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  await DB.prepare(`DELETE FROM daily_records WHERE id=?`).bind(id).run()
  return c.json({ success: true })
})

// ============================================================
// 分析・提案 API
// ============================================================

app.get('/api/suggest', async (c) => {
  const { DB } = c.env
  const chiefPresent = c.req.query('chief') !== 'false'
  const targetDate = c.req.query('date') || new Date().toISOString().slice(0, 10)

  const mainMenus = await DB.prepare(`
    SELECT m.id, m.name, m.requires_chief, m.notes,
      MAX(dr.record_date) as last_served_date,
      COUNT(dmi.id) as total_served,
      CAST(julianday(?) - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id AND dmi.item_type = 'main'
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id
    WHERE m.is_active = 1 AND m.category = 'main'
      AND (m.requires_chief = 0 OR ? = 1)
    GROUP BY m.id
    ORDER BY CASE WHEN MAX(dr.record_date) IS NULL THEN 0 ELSE 1 END ASC, days_since_last DESC
  `).bind(targetDate, chiefPresent ? 1 : 0).all()

  const results = mainMenus.results as any[]
  const alerts = results.filter(m => !m.last_served_date || m.days_since_last >= 30)
  const suggestions = results.slice(0, 10)

  const sideMenus = await DB.prepare(`
    SELECT m.id, m.name, m.requires_chief, m.notes,
      MAX(dr.record_date) as last_served_date,
      COUNT(dmi.id) as total_served,
      CAST(julianday(?) - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id AND dmi.item_type = 'side'
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id
    WHERE m.is_active = 1 AND m.category = 'side'
    GROUP BY m.id
    ORDER BY CASE WHEN MAX(dr.record_date) IS NULL THEN 0 ELSE 1 END ASC, days_since_last DESC
  `).bind(targetDate).all()

  const sideResults = sideMenus.results as any[]
  const sideAlerts = sideResults.filter(m => !m.last_served_date || m.days_since_last >= 30)
  const sideSuggestions = sideResults.slice(0, 5)

  return c.json({
    success: true,
    data: {
      chief_present: chiefPresent, target_date: targetDate,
      main: { alerts, suggestions },
      side: { alerts: sideAlerts, suggestions: sideSuggestions }
    }
  })
})

app.get('/api/stats', async (c) => {
  const { DB } = c.env
  const days = parseInt(c.req.query('days') || '90')

  const stats = await DB.prepare(`
    SELECT m.id, m.name, m.category, m.requires_chief,
      COUNT(dmi.id) as served_count,
      MAX(dr.record_date) as last_served_date,
      MIN(dr.record_date) as first_served_date,
      CAST(julianday('now') - julianday(MAX(dr.record_date)) AS INTEGER) as days_since_last
    FROM menus m
    LEFT JOIN daily_menu_items dmi ON m.id = dmi.menu_id
    LEFT JOIN daily_records dr ON dmi.record_id = dr.id AND dr.record_date >= date('now', ? || ' days')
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
    /* ===== 文字サイズ変数 ===== */
    :root { --fs-xs:0.75rem; --fs-sm:0.875rem; --fs-base:1rem; --fs-lg:1.125rem; --fs-xl:1.25rem; }
    body.font-md { --fs-xs:0.875rem; --fs-sm:1rem; --fs-base:1.125rem; --fs-lg:1.25rem; --fs-xl:1.375rem; }
    body.font-lg { --fs-xs:1rem; --fs-sm:1.125rem; --fs-base:1.25rem; --fs-lg:1.5rem; --fs-xl:1.75rem; }

    body { font-family: 'Hiragino Sans', 'Noto Sans JP', sans-serif; font-size: var(--fs-base); }
    .txt-xs  { font-size: var(--fs-xs) !important; }
    .txt-sm  { font-size: var(--fs-sm) !important; }
    .txt-base{ font-size: var(--fs-base) !important; }
    .txt-lg  { font-size: var(--fs-lg) !important; }
    .txt-xl  { font-size: var(--fs-xl) !important; }

    .tab-active { border-bottom: 3px solid #f97316; color: #f97316; font-weight: 700; }
    .tab-btn { transition: all 0.2s; }
    .page { display: none; }
    .page.active { display: block; }
    .alert-row { background: #fff7ed; border-left: 4px solid #f97316; }
    .never-served { background: #fef2f2; border-left: 4px solid #ef4444; }
    .badge-chief { background: #fee2e2; color: #dc2626; font-size: 0.65rem; padding: 1px 5px; border-radius: 9999px; white-space:nowrap; }
    .badge-ok { background: #dcfce7; color: #16a34a; font-size: 0.65rem; padding: 1px 5px; border-radius: 9999px; }
    .fade-in { animation: fadeIn 0.3s ease; }
    @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    .spinner { border: 3px solid #f3f3f3; border-top: 3px solid #f97316; border-radius: 50%; width: 28px; height: 28px; animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .btn-primary { background: #f97316; color: white; }
    .btn-primary:hover { background: #ea6c0a; }
    .btn-danger { background: #ef4444; color: white; }
    .btn-danger:hover { background: #dc2626; }
    input[type="date"]::-webkit-calendar-picker-indicator { cursor: pointer; }
    .menu-chip { display: inline-flex; align-items: center; background: #fff7ed; border: 1px solid #fed7aa; border-radius: 6px; padding: 5px 11px; margin: 3px; font-size: var(--fs-sm); cursor: pointer; transition: all 0.15s; }
    .menu-chip.selected { background: #f97316; border-color: #f97316; color: white; }
    .menu-chip:hover { border-color: #f97316; }
    .side-chip { background: #f0fdf4; border-color: #bbf7d0; }
    .side-chip.selected { background: #16a34a; border-color: #16a34a; color: white; }
    .side-chip:hover { border-color: #16a34a; }
    ::-webkit-scrollbar { width: 4px; } ::-webkit-scrollbar-track { background: #f1f1f1; } ::-webkit-scrollbar-thumb { background: #ccc; border-radius: 4px; }
    .menu-row { display:flex; align-items:center; gap:8px; padding:10px 0; border-bottom:1px solid #f3f4f6; }
    .menu-row:last-child { border-bottom:none; }
    .move-btn { width:32px; height:32px; border-radius:8px; background:#f3f4f6; display:flex; align-items:center; justify-content:center; color:#6b7280; flex-shrink:0; cursor:pointer; transition:all 0.15s; }
    .move-btn:hover { background:#fed7aa; color:#ea580c; }
    .move-btn:disabled { opacity:0.25; cursor:not-allowed; }
    .icon-btn { width:34px; height:34px; border-radius:8px; display:flex; align-items:center; justify-content:center; flex-shrink:0; cursor:pointer; transition:all 0.15s; }
    /* 文字サイズ切替ボタン */
    .fs-btn { padding:6px 14px; border-radius:8px; font-weight:700; border:2px solid #e5e7eb; background:white; color:#6b7280; cursor:pointer; transition:all 0.15s; font-size:var(--fs-sm); }
    .fs-btn.active { border-color:#f97316; background:#fff7ed; color:#f97316; }
  </style>
</head>
<body class="bg-gray-50 min-h-screen">

<!-- ヘッダー -->
<header class="bg-orange-500 text-white shadow-md sticky top-0 z-50">
  <div class="max-w-2xl mx-auto px-4 py-3 flex items-center justify-between">
    <h1 class="txt-lg font-bold flex items-center gap-2">
      <i class="fas fa-box-open"></i> お弁当メニュー管理
    </h1>
    <div id="today-date" class="txt-sm opacity-90"></div>
  </div>
</header>

<!-- タブナビゲーション -->
<nav class="bg-white border-b sticky top-14 z-40 shadow-sm">
  <div class="max-w-2xl mx-auto flex">
    <button class="tab-btn tab-active flex-1 py-3 txt-sm flex flex-col items-center gap-1" onclick="showPage('record')">
      <i class="fas fa-calendar-day"></i><span>今日の記録</span>
    </button>
    <button class="tab-btn flex-1 py-3 txt-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('suggest')">
      <i class="fas fa-lightbulb"></i><span>提案</span>
    </button>
    <button class="tab-btn flex-1 py-3 txt-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('history')">
      <i class="fas fa-history"></i><span>履歴</span>
    </button>
    <button class="tab-btn flex-1 py-3 txt-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('menus')">
      <i class="fas fa-utensils"></i><span>メニュー</span>
    </button>
    <button class="tab-btn flex-1 py-3 txt-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('stats')">
      <i class="fas fa-chart-bar"></i><span>統計</span>
    </button>
  </div>
</nav>

<main class="max-w-2xl mx-auto pb-20">

<!-- ========== 今日の記録ページ ========== -->
<div id="page-record" class="page active px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 txt-lg flex items-center gap-2">
      <i class="fas fa-calendar-day text-orange-500"></i> 日次メニュー記録
    </h2>
    <div class="mb-4">
      <label class="block txt-sm text-gray-500 mb-1 font-medium">提供日</label>
      <input type="date" id="rec-date" class="w-full border rounded-lg px-3 py-2 txt-base focus:outline-none focus:ring-2 focus:ring-orange-300">
    </div>
    <div class="mb-4 flex items-center gap-3">
      <label class="txt-base font-medium text-gray-700">責任者（調理長）</label>
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" id="rec-chief" class="w-5 h-5 accent-orange-500" checked>
        <span class="txt-base font-medium">在席</span>
      </label>
    </div>
    <div class="mb-4">
      <div class="flex items-center justify-between mb-2">
        <label class="txt-base font-medium text-gray-700">🍱 メインメニュー</label>
        <span id="main-selected-count" class="txt-sm text-orange-500 font-bold"></span>
      </div>
      <div id="main-menu-chips" class="flex flex-wrap gap-1">
        <div class="spinner mx-auto my-2"></div>
      </div>
    </div>
    <div class="mb-4">
      <div class="flex items-center justify-between mb-2">
        <label class="txt-base font-medium text-gray-700">🥗 副菜（0〜2品）</label>
        <span id="side-selected-count" class="txt-sm text-green-600 font-bold"></span>
      </div>
      <div id="side-menu-chips" class="flex flex-wrap gap-1">
        <div class="spinner mx-auto my-2"></div>
      </div>
    </div>
    <div class="mb-4">
      <label class="block txt-sm text-gray-500 mb-1 font-medium">メモ（任意）</label>
      <textarea id="rec-notes" rows="2" placeholder="特記事項など..." class="w-full border rounded-lg px-3 py-2 txt-base focus:outline-none focus:ring-2 focus:ring-orange-300 resize-none"></textarea>
    </div>
    <button onclick="saveRecord()" class="w-full btn-primary rounded-xl py-4 font-bold txt-lg shadow-sm transition-all active:scale-95">
      <i class="fas fa-save mr-2"></i>記録を保存
    </button>
  </div>
  <div id="today-preview" class="bg-white rounded-xl shadow-sm p-4 hidden">
    <h3 class="font-bold text-gray-600 txt-base mb-2 flex items-center gap-2">
      <i class="fas fa-check-circle text-green-500"></i> 保存済みの記録
    </h3>
    <div id="today-preview-content"></div>
  </div>
</div>

<!-- ========== 提案ページ ========== -->
<div id="page-suggest" class="page px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 txt-lg flex items-center gap-2">
      <i class="fas fa-lightbulb text-orange-500"></i> メニュー提案
    </h2>
    <div class="flex items-center gap-3 mb-4 p-3 bg-orange-50 rounded-lg">
      <i class="fas fa-user-tie text-orange-400 txt-lg"></i>
      <label class="txt-base font-medium text-gray-700 flex-1">責任者（調理長）が在席する</label>
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" id="sug-chief" class="w-5 h-5 accent-orange-500" checked onchange="loadSuggestions()">
        <span class="txt-base font-medium" id="sug-chief-label">在席</span>
      </label>
    </div>
    <button onclick="loadSuggestions()" class="w-full btn-primary rounded-xl py-3 font-bold txt-base mb-4 transition-all active:scale-95">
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
    <h2 class="font-bold text-gray-700 mb-3 txt-lg flex items-center gap-2">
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
    <button onclick="showMenuTab('main')" id="menu-tab-main" class="flex-1 btn-primary rounded-xl py-3 txt-base font-bold">🍱 メインメニュー</button>
    <button onclick="showMenuTab('side')" id="menu-tab-side" class="flex-1 bg-gray-100 text-gray-500 rounded-xl py-3 txt-base font-bold">🥗 副菜</button>
  </div>

  <!-- メニュー追加フォーム -->
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h3 class="font-bold text-gray-700 txt-base mb-3 flex items-center gap-2">
      <i class="fas fa-plus-circle text-orange-500"></i> 新しいメニューを追加
    </h3>
    <input type="text" id="new-menu-name" placeholder="メニュー名を入力" class="w-full border rounded-lg px-3 py-3 txt-base mb-3 focus:outline-none focus:ring-2 focus:ring-orange-300">
    <div id="chief-check-wrap" class="flex items-center gap-3 mb-3">
      <label class="flex items-center gap-2 cursor-pointer txt-base">
        <input type="checkbox" id="new-menu-chief" class="w-5 h-5 accent-red-500">
        <span class="text-red-600 font-bold">責任者必須メニュー</span>
      </label>
    </div>
    <input type="text" id="new-menu-notes" placeholder="備考（任意）" class="w-full border rounded-lg px-3 py-3 txt-base mb-3 focus:outline-none focus:ring-2 focus:ring-orange-300">
    <button onclick="addMenu()" class="w-full btn-primary rounded-xl py-3 font-bold txt-base transition-all active:scale-95">
      <i class="fas fa-plus mr-2"></i>追加する
    </button>
  </div>

  <!-- メニュー一覧 -->
  <div class="bg-white rounded-xl shadow-sm p-4">
    <div class="flex items-center justify-between mb-3">
      <h3 class="font-bold text-gray-700 txt-base" id="menu-list-title">メインメニュー一覧</h3>
      <span id="menu-count" class="txt-sm text-gray-400"></span>
    </div>
    <p class="txt-xs text-gray-400 mb-3 flex items-center gap-1">
      <i class="fas fa-arrows-alt-v text-gray-300"></i> ↑↓ボタンで並び順を変更できます
    </p>
    <div id="menu-list-content">
      <div class="flex justify-center py-6"><div class="spinner"></div></div>
    </div>
  </div>
</div>

<!-- ========== 統計ページ ========== -->
<div id="page-stats" class="page px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h2 class="font-bold text-gray-700 mb-3 txt-lg flex items-center gap-2">
      <i class="fas fa-chart-bar text-orange-500"></i> 提供頻度統計
    </h2>
    <div class="flex gap-2 mb-4">
      <button onclick="loadStats(30)" class="flex-1 bg-orange-100 text-orange-700 rounded-lg py-2 txt-sm font-bold">30日</button>
      <button onclick="loadStats(60)" class="flex-1 bg-gray-100 text-gray-600 rounded-lg py-2 txt-sm font-bold">60日</button>
      <button onclick="loadStats(90)" class="flex-1 bg-gray-100 text-gray-600 rounded-lg py-2 txt-sm font-bold">90日</button>
    </div>
    <div id="stats-content">
      <div class="flex justify-center py-6"><div class="spinner"></div></div>
    </div>
  </div>
</div>

<!-- ========== 設定ページ（文字サイズ） ========== -->
<div id="page-settings" class="page px-4 pt-4 fade-in">
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <h2 class="font-bold text-gray-700 mb-4 txt-lg flex items-center gap-2">
      <i class="fas fa-cog text-orange-500"></i> 設定
    </h2>
    <div class="mb-6">
      <label class="block font-bold text-gray-700 txt-base mb-3">📝 文字の大きさ</label>
      <div class="flex gap-3">
        <button class="fs-btn" id="fs-small" onclick="setFontSize('small')">小</button>
        <button class="fs-btn active" id="fs-medium" onclick="setFontSize('medium')">中</button>
        <button class="fs-btn" id="fs-large" onclick="setFontSize('large')">大</button>
      </div>
      <p class="txt-sm text-gray-400 mt-3">設定は次回起動時も保持されます</p>
    </div>
    <div class="bg-orange-50 rounded-xl p-4">
      <p class="txt-base text-gray-600 font-medium mb-1">プレビュー</p>
      <p class="txt-lg text-gray-700 font-bold">唐揚げ弁当</p>
      <p class="txt-sm text-gray-400">最終：2026年5月14日（水）・計5回</p>
    </div>
  </div>
</div>

</main>

<!-- トースト通知 -->
<div id="toast" class="fixed bottom-6 left-1/2 -translate-x-1/2 px-5 py-3 rounded-xl txt-base shadow-lg z-50 hidden transition-all bg-gray-800 text-white"></div>

<!-- 確認ダイアログ -->
<div id="confirm-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center px-4">
  <div class="bg-white rounded-2xl p-6 w-full max-w-sm shadow-xl">
    <p id="confirm-msg" class="txt-base text-gray-700 font-medium mb-5 text-center leading-relaxed"></p>
    <div class="flex gap-3">
      <button id="confirm-cancel" class="flex-1 bg-gray-100 text-gray-700 rounded-xl py-3 font-bold txt-base">キャンセル</button>
      <button id="confirm-ok" class="flex-1 btn-danger rounded-xl py-3 font-bold txt-base">削除する</button>
    </div>
  </div>
</div>

<!-- メニュー編集モーダル -->
<div id="edit-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center px-4">
  <div class="bg-white rounded-2xl p-5 w-full max-w-sm shadow-xl">
    <h3 class="font-bold text-gray-700 mb-4 txt-lg">メニューを編集</h3>
    <input type="hidden" id="edit-menu-id">
    <input type="text" id="edit-menu-name" class="w-full border rounded-lg px-3 py-3 txt-base mb-3 focus:outline-none focus:ring-2 focus:ring-orange-300" placeholder="メニュー名">
    <div class="flex items-center gap-3 mb-3">
      <label class="flex items-center gap-2 cursor-pointer txt-base">
        <input type="checkbox" id="edit-menu-chief" class="w-5 h-5 accent-red-500">
        <span class="text-red-600 font-bold">責任者必須</span>
      </label>
    </div>
    <input type="text" id="edit-menu-notes" placeholder="備考（任意）" class="w-full border rounded-lg px-3 py-3 txt-base mb-4 focus:outline-none focus:ring-2 focus:ring-orange-300">
    <div class="flex gap-2">
      <button onclick="closeEditModal()" class="flex-1 bg-gray-100 text-gray-700 rounded-xl py-3 font-bold txt-base">キャンセル</button>
      <button onclick="saveEditMenu()" class="flex-1 btn-primary rounded-xl py-3 font-bold txt-base">保存する</button>
    </div>
  </div>
</div>

<script src="/static/app.js"></script>
</body>
</html>`
}

export default app
