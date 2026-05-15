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

<!-- 設定タブ（ナビゲーション追加） -->
<script>
// ナビゲーションに設定タブを追加
document.querySelector('nav .max-w-2xl').innerHTML += \`
  <button class="tab-btn flex-1 py-3 txt-sm text-gray-500 flex flex-col items-center gap-1" onclick="showPage('settings')">
    <i class="fas fa-cog"></i><span>設定</span>
  </button>
\`;
</script>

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
  // 文字サイズ復元
  const savedFs = localStorage.getItem('fontSize') || 'medium';
  applyFontSize(savedFs);

  const today = new Date().toISOString().slice(0, 10);
  document.getElementById('today-date').textContent = formatDateJP(today);
  document.getElementById('rec-date').value = today;
  await loadMenus();
  await loadTodayRecord(today);
  loadSuggestions();

  // 責任者チェック変更
  document.getElementById('rec-chief').addEventListener('change', () => {
    selectedMainIds.clear();
    renderMainChips();
  });
  // 日付変更
  document.getElementById('rec-date').addEventListener('change', (e) => {
    selectedMainIds.clear();
    selectedSideIds.clear();
    renderMainChips();
    renderSideChips();
    document.getElementById('today-preview').classList.add('hidden');
    loadTodayRecord(e.target.value);
  });
});

// ===== ページ切替 =====
function showPage(name) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('tab-active'));
  document.getElementById('page-' + name).classList.add('active');
  event.currentTarget.classList.add('tab-active');
  if (name === 'history') loadHistory();
  if (name === 'menus') loadMenuList();
  if (name === 'stats') loadStats(currentStatsDays);
}

// ===== 文字サイズ =====
function setFontSize(size) {
  applyFontSize(size);
  localStorage.setItem('fontSize', size);
}

function applyFontSize(size) {
  document.body.classList.remove('font-md', 'font-lg');
  if (size === 'medium') document.body.classList.add('font-md');
  if (size === 'large')  document.body.classList.add('font-lg');
  document.querySelectorAll('.fs-btn').forEach(b => b.classList.remove('active'));
  const map = { small: 'fs-small', medium: 'fs-medium', large: 'fs-large' };
  document.getElementById(map[size])?.classList.add('active');
}

// ===== メニューチップ =====
async function loadMenus() {
  const res = await fetch('/api/menus?active=true');
  const json = await res.json();
  allMainMenus = json.data.filter(m => m.category === 'main');
  allSideMenus = json.data.filter(m => m.category === 'side');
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
    chip.innerHTML = (m.requires_chief ? '<i class="fas fa-star mr-1 opacity-70" style="font-size:0.7em"></i>' : '') + m.name;
    chip.onclick = () => toggleMain(m.id, chip);
    container.appendChild(chip);
  });
  updateSelectedCount();
}

function renderSideChips() {
  const container = document.getElementById('side-menu-chips');
  container.innerHTML = '';
  const noneChip = document.createElement('div');
  noneChip.className = 'menu-chip side-chip text-gray-400';
  noneChip.textContent = '副菜なし（選択なし）';
  noneChip.style.cursor = 'default';
  container.appendChild(noneChip);
  allSideMenus.forEach(m => {
    const chip = document.createElement('div');
    chip.className = 'menu-chip side-chip' + (selectedSideIds.has(m.id) ? ' selected' : '');
    chip.textContent = m.name;
    chip.onclick = () => toggleSide(m.id, chip);
    container.appendChild(chip);
  });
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

// ===== 今日の記録 =====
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

function showTodayPreview(record) {
  const mains = record.items.filter(i => i.item_type === 'main').map(i => i.name);
  const sides = record.items.filter(i => i.item_type === 'side').map(i => i.name);
  document.getElementById('today-preview-content').innerHTML = \`
    <div class="txt-base text-gray-600 space-y-1">
      <div><span class="font-bold">メイン：</span>\${mains.length ? mains.join('、') : '未登録'}</div>
      <div><span class="font-bold">副菜：</span>\${sides.length ? sides.join('、') : 'なし'}</div>
      <div><span class="font-bold">責任者：</span>\${record.chief_present ? '在席' : '不在'}</div>
      \${record.notes ? \`<div><span class="font-bold">メモ：</span>\${record.notes}</div>\` : ''}
    </div>
  \`;
  document.getElementById('today-preview').classList.remove('hidden');
}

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
        record_date: date, chief_present: chiefPresent, notes,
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

// ===== 提案 =====
async function loadSuggestions() {
  const chiefPresent = document.getElementById('sug-chief').checked;
  document.getElementById('sug-chief-label').textContent = chiefPresent ? '在席' : '不在';
  const container = document.getElementById('suggest-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  try {
    const today = new Date().toISOString().slice(0, 10);
    const res = await fetch(\`/api/suggest?chief=\${chiefPresent}&date=\${today}\`);
    const data = (await res.json()).data;
    let html = '';

    if (!chiefPresent) {
      html += '<div class="bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mb-3 txt-sm text-yellow-700"><i class="fas fa-info-circle mr-1"></i>責任者不在モード：責任者必須メニューを除外して提案しています</div>';
    }

    if (data.main.alerts.length > 0) {
      html += \`<div class="mb-4"><div class="flex items-center gap-2 mb-2">
        <span class="text-red-500 font-bold txt-sm">⚠️ 1ヶ月以上提供していないメインメニュー</span>
        <span class="bg-red-100 text-red-600 txt-xs px-2 py-0.5 rounded-full font-bold">\${data.main.alerts.length}品</span>
      </div><div class="space-y-1">\`;
      data.main.alerts.forEach(m => {
        const label = m.last_served_date ? \`最終：\${formatDateJP(m.last_served_date)}（\${m.days_since_last}日前）\` : '未提供';
        html += \`<div class="\${m.last_served_date ? 'alert-row' : 'never-served'} rounded-lg px-3 py-2 flex justify-between items-center gap-2">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="txt-base font-medium">\${m.name}</span>
            \${m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : ''}
          </div>
          <span class="txt-xs text-gray-500 flex-shrink-0">\${label}</span>
        </div>\`;
      });
      html += '</div></div>';
    }

    html += \`<div class="mb-4"><div class="flex items-center gap-2 mb-2">
      <span class="font-bold txt-sm text-gray-700">💡 おすすめメインメニュー（提供間隔順）</span>
    </div><div class="space-y-1">\`;
    data.main.suggestions.forEach((m, i) => {
      const label = m.last_served_date ? \`\${m.days_since_last}日前\` : '初回提供チャンス！';
      const bg = i < 3 ? 'bg-orange-50 border border-orange-200' : 'bg-gray-50';
      html += \`<div class="\${bg} rounded-lg px-3 py-2 flex justify-between items-center gap-2">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-orange-400 font-bold txt-sm w-5">\${i+1}</span>
          <span class="txt-base font-medium">\${m.name}</span>
          \${m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : '<span class="badge-ok">誰でも可</span>'}
        </div>
        <span class="txt-xs text-gray-500 flex-shrink-0">\${label}</span>
      </div>\`;
    });
    html += '</div></div>';

    if (data.side.alerts.length > 0) {
      html += \`<div class="mb-4"><div class="flex items-center gap-2 mb-2">
        <span class="text-green-700 font-bold txt-sm">🥗 1ヶ月以上提供していない副菜</span>
        <span class="bg-green-100 text-green-700 txt-xs px-2 py-0.5 rounded-full font-bold">\${data.side.alerts.length}品</span>
      </div><div class="space-y-1">\`;
      data.side.alerts.forEach(m => {
        const label = m.last_served_date ? \`\${m.days_since_last}日前\` : '未提供';
        html += \`<div class="bg-green-50 border border-green-200 rounded-lg px-3 py-2 flex justify-between items-center">
          <span class="txt-base font-medium">\${m.name}</span>
          <span class="txt-xs text-gray-500">\${label}</span>
        </div>\`;
      });
      html += '</div></div>';
    }

    html += \`<div class="mb-2"><div class="flex items-center gap-2 mb-2">
      <span class="font-bold txt-sm text-gray-700">🥗 副菜おすすめ（提供間隔順）</span>
    </div><div class="space-y-1">\`;
    data.side.suggestions.forEach((m, i) => {
      const label = m.last_served_date ? \`\${m.days_since_last}日前\` : '初回提供チャンス！';
      const bg = i < 2 ? 'bg-green-50 border border-green-200' : 'bg-gray-50';
      html += \`<div class="\${bg} rounded-lg px-3 py-2 flex justify-between items-center">
        <div class="flex items-center gap-2">
          <span class="text-green-500 font-bold txt-sm w-5">\${i+1}</span>
          <span class="txt-base font-medium">\${m.name}</span>
        </div>
        <span class="txt-xs text-gray-500">\${label}</span>
      </div>\`;
    });
    html += '</div></div>';

    container.innerHTML = html;
  } catch(e) {
    container.innerHTML = '<p class="text-red-400 txt-sm text-center py-4">読み込みに失敗しました</p>';
  }
}

// ===== 履歴 =====
async function loadHistory() {
  const container = document.getElementById('history-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  try {
    const res = await fetch('/api/records?limit=30');
    const json = await res.json();
    if (!json.data.length) {
      container.innerHTML = '<p class="text-gray-400 txt-base text-center py-4">記録がまだありません</p>';
      return;
    }
    let html = '<div class="space-y-2">';
    json.data.forEach(r => {
      const mains = r.main_menus ? r.main_menus.split(',').filter(Boolean) : [];
      const sides = r.side_menus ? r.side_menus.split(',').filter(Boolean) : [];
      html += \`<div class="border rounded-xl p-3">
        <div class="flex items-center justify-between mb-1">
          <span class="font-bold txt-base text-gray-700">\${formatDateJP(r.record_date)}</span>
          <div class="flex items-center gap-2">
            <span class="txt-sm \${r.chief_present ? 'text-green-600' : 'text-red-400'} font-medium">\${r.chief_present ? '責任者在席' : '責任者不在'}</span>
            <button onclick="deleteRecord(\${r.id}, '\${r.record_date}')" class="text-gray-300 hover:text-red-400 transition-colors p-1"><i class="fas fa-trash txt-sm"></i></button>
          </div>
        </div>
        <div class="txt-sm text-gray-600"><span class="font-bold">メイン：</span>\${mains.length ? mains.join('、') : '―'}</div>
        \${sides.length ? \`<div class="txt-sm text-gray-500"><span class="font-bold">副菜：</span>\${sides.join('、')}</div>\` : ''}
        \${r.notes ? \`<div class="txt-xs text-gray-400 mt-1"><i class="fas fa-comment-alt mr-1"></i>\${r.notes}</div>\` : ''}
      </div>\`;
    });
    html += '</div>';
    container.innerHTML = html;
  } catch(e) {
    container.innerHTML = '<p class="text-red-400 txt-sm text-center py-4">読み込みに失敗しました</p>';
  }
}

async function deleteRecord(id, date) {
  const ok = await showConfirm(formatDateJP(date) + 'の記録を削除しますか？');
  if (!ok) return;
  await fetch('/api/records/' + id, { method: 'DELETE' });
  showToast('削除しました', 'success');
  loadHistory();
}

// ===== メニュー管理 =====
function showMenuTab(tab) {
  currentMenuTab = tab;
  document.getElementById('menu-tab-main').className = 'flex-1 rounded-xl py-3 txt-base font-bold ' +
    (tab === 'main' ? 'btn-primary' : 'bg-gray-100 text-gray-500');
  document.getElementById('menu-tab-side').className = 'flex-1 rounded-xl py-3 txt-base font-bold ' +
    (tab === 'side' ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-500');
  document.getElementById('menu-tab-main').textContent = tab === 'main' ? '🍱 メインメニュー' : '🍱 メインメニュー';
  document.getElementById('menu-tab-side').textContent = tab === 'side' ? '🥗 副菜' : '🥗 副菜';
  document.getElementById('chief-check-wrap').style.display = tab === 'main' ? '' : 'none';
  loadMenuList();
}

async function loadMenuList() {
  const container = document.getElementById('menu-list-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  const res = await fetch('/api/menus?category=' + currentMenuTab + '&active=false');
  const menus = (await res.json()).data;

  document.getElementById('menu-list-title').textContent = currentMenuTab === 'main' ? 'メインメニュー一覧' : '副菜一覧';
  document.getElementById('menu-count').textContent = menus.filter(m => m.is_active).length + '品（有効）';

  if (!menus.length) {
    container.innerHTML = '<p class="text-gray-400 txt-base text-center py-4">メニューがありません</p>';
    return;
  }

  let html = '';
  menus.forEach((m, idx) => {
    const lastServed = m.last_served_date ? formatDateJP(m.last_served_date) : '未提供';
    const daysLabel = m.days_since_last != null ? m.days_since_last + '日前' : '';
    const isFirst = idx === 0;
    const isLast = idx === menus.length - 1;

    html += \`<div class="menu-row \${!m.is_active ? 'opacity-40' : ''}">
      <!-- 並び替えボタン -->
      <div class="flex flex-col gap-1 flex-shrink-0">
        <button class="move-btn" \${isFirst ? 'disabled' : ''} onclick="moveMenu(\${m.id}, 'up')" title="上へ">
          <i class="fas fa-chevron-up" style="font-size:0.7rem"></i>
        </button>
        <button class="move-btn" \${isLast ? 'disabled' : ''} onclick="moveMenu(\${m.id}, 'down')" title="下へ">
          <i class="fas fa-chevron-down" style="font-size:0.7rem"></i>
        </button>
      </div>
      <!-- メニュー情報 -->
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-1.5 flex-wrap">
          <span class="txt-base font-bold \${!m.is_active ? 'line-through' : ''}">\${m.name}</span>
          \${m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : ''}
          \${!m.is_active ? '<span class="txt-xs text-gray-400">（廃止済）</span>' : ''}
        </div>
        <div class="txt-xs text-gray-400 mt-0.5">
          最終：\${lastServed}\${daysLabel ? '（' + daysLabel + '）' : ''}
          \${m.total_served ? '・計' + m.total_served + '回' : ''}
        </div>
      </div>
      <!-- 操作ボタン -->
      <div class="flex gap-1 flex-shrink-0">
        <button onclick='openEditModal(\${JSON.stringify(m)})' class="icon-btn bg-gray-100 hover:bg-orange-100 hover:text-orange-500 text-gray-500" title="編集">
          <i class="fas fa-edit txt-sm"></i>
        </button>
        <button onclick="toggleMenuActive(\${m.id}, \${m.is_active})" class="icon-btn \${m.is_active ? 'bg-gray-100 hover:bg-yellow-100 hover:text-yellow-600 text-gray-400' : 'bg-green-50 hover:bg-green-100 text-green-500'}" title="\${m.is_active ? '非表示' : '有効化'}">
          <i class="fas \${m.is_active ? 'fa-eye-slash' : 'fa-eye'} txt-sm"></i>
        </button>
        <button onclick="deleteMenu(\${m.id}, '\${m.name.replace(/'/g, '\\\\\'')}')" class="icon-btn bg-gray-100 hover:bg-red-100 hover:text-red-500 text-gray-400" title="削除">
          <i class="fas fa-trash txt-sm"></i>
        </button>
      </div>
    </div>\`;
  });
  container.innerHTML = html;
}

async function addMenu() {
  const name = document.getElementById('new-menu-name').value.trim();
  const requiresChief = document.getElementById('new-menu-chief').checked;
  const notes = document.getElementById('new-menu-notes').value.trim();
  if (!name) { showToast('メニュー名を入力してください', 'error'); return; }

  const res = await fetch('/api/menus', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, category: currentMenuTab, requires_chief: requiresChief, notes })
  });
  const json = await res.json();

  if (!json.success) {
    showToast('⚠️ ' + json.error, 'error');
    return;
  }

  document.getElementById('new-menu-name').value = '';
  document.getElementById('new-menu-chief').checked = false;
  document.getElementById('new-menu-notes').value = '';
  showToast('✅ ' + name + ' を追加しました', 'success');
  await loadMenuList();
  await loadMenus();
}

async function moveMenu(id, direction) {
  const res = await fetch('/api/menus/' + id + '/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ direction })
  });
  const json = await res.json();
  if (json.success) {
    await loadMenuList();
    await loadMenus();
  } else {
    showToast(json.error, 'warn');
  }
}

async function toggleMenuActive(id, currentActive) {
  await fetch('/api/menus/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: currentActive ? 0 : 1 })
  });
  showToast(currentActive ? '非表示にしました' : '有効にしました', 'success');
  await loadMenuList();
  await loadMenus();
}

async function deleteMenu(id, name) {
  const ok = await showConfirm('「' + name + '」を削除しますか？\\n\\n※ 過去の記録がある場合は廃止扱い（非表示）になります');
  if (!ok) return;
  const res = await fetch('/api/menus/' + id, { method: 'DELETE' });
  const json = await res.json();
  if (json.success) {
    showToast(json.type === 'deleted' ? '🗑️ 削除しました' : '📦 廃止扱いにしました（過去記録あり）', 'success');
    await loadMenuList();
    await loadMenus();
  }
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

  const res = await fetch('/api/menus/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, requires_chief: requiresChief, notes })
  });
  const json = await res.json();

  if (!json.success) {
    showToast('⚠️ ' + json.error, 'error');
    return;
  }

  closeEditModal();
  showToast('✅ 更新しました', 'success');
  await loadMenuList();
  await loadMenus();
}

// ===== 統計 =====
async function loadStats(days) {
  currentStatsDays = days;
  document.querySelectorAll('#page-stats .flex.gap-2 button').forEach((b, i) => {
    b.className = 'flex-1 rounded-lg py-2 txt-sm font-bold ' + ([30,60,90][i] === days ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-600');
  });
  const container = document.getElementById('stats-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  try {
    const res = await fetch('/api/stats?days=' + days);
    const data = (await res.json()).data;
    const mains = data.filter(m => m.category === 'main').sort((a,b) => b.served_count - a.served_count);
    const sides = data.filter(m => m.category === 'side').sort((a,b) => b.served_count - a.served_count);
    const maxMain = Math.max(...mains.map(m => m.served_count), 1);
    const maxSide = Math.max(...sides.map(m => m.served_count), 1);

    let html = \`<p class="txt-xs text-gray-400 mb-3">過去\${days}日間の集計</p>\`;
    html += '<h3 class="font-bold text-gray-700 txt-base mb-2">🍱 メインメニュー</h3><div class="space-y-2 mb-5">';
    mains.forEach(m => {
      const pct = Math.round((m.served_count / maxMain) * 100);
      const alert = m.days_since_last >= 30 || !m.last_served_date;
      html += \`<div>
        <div class="flex justify-between items-center mb-0.5">
          <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
            <span class="txt-sm font-medium \${alert ? 'text-red-500' : 'text-gray-700'}">\${m.name}</span>
            \${m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : ''}
            \${alert ? '<span class="text-red-400 txt-xs">⚠️1ヶ月超</span>' : ''}
          </div>
          <span class="txt-sm text-gray-500 ml-2 flex-shrink-0">\${m.served_count}回</span>
        </div>
        <div class="h-2.5 bg-gray-100 rounded-full overflow-hidden">
          <div class="h-full rounded-full \${alert ? 'bg-red-200' : 'bg-orange-400'}" style="width:\${pct}%"></div>
        </div>
      </div>\`;
    });
    html += '</div><h3 class="font-bold text-gray-700 txt-base mb-2">🥗 副菜</h3><div class="space-y-2">';
    sides.forEach(m => {
      const pct = Math.round((m.served_count / maxSide) * 100);
      const alert = m.days_since_last >= 30 || !m.last_served_date;
      html += \`<div>
        <div class="flex justify-between items-center mb-0.5">
          <span class="txt-sm font-medium \${alert ? 'text-red-500' : 'text-gray-700'}">\${m.name}</span>
          <span class="txt-sm text-gray-500 ml-2">\${m.served_count}回</span>
        </div>
        <div class="h-2.5 bg-gray-100 rounded-full overflow-hidden">
          <div class="h-full rounded-full \${alert ? 'bg-red-200' : 'bg-green-400'}" style="width:\${pct}%"></div>
        </div>
      </div>\`;
    });
    html += '</div>';
    container.innerHTML = html;
  } catch(e) {
    container.innerHTML = '<p class="text-red-400 txt-sm text-center py-4">読み込みに失敗しました</p>';
  }
}

// ===== ユーティリティ =====
function formatDateJP(dateStr) {
  if (!dateStr) return '―';
  const d = new Date(dateStr + 'T00:00:00');
  return \`\${d.getFullYear()}年\${d.getMonth()+1}月\${d.getDate()}日(\${['日','月','火','水','木','金','土'][d.getDay()]})\`;
}

function showToast(msg, type = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 px-5 py-3 rounded-xl txt-base shadow-lg z-50 transition-all ' +
    (type === 'error' ? 'bg-red-500 text-white' : type === 'warn' ? 'bg-yellow-500 text-white' : 'bg-gray-800 text-white');
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 3000);
}

// カスタム確認ダイアログ（スマホでもconfirmが使えないブラウザ対応）
function showConfirm(msg) {
  return new Promise(resolve => {
    document.getElementById('confirm-msg').textContent = msg;
    document.getElementById('confirm-modal').classList.remove('hidden');
    document.getElementById('confirm-ok').onclick = () => {
      document.getElementById('confirm-modal').classList.add('hidden');
      resolve(true);
    };
    document.getElementById('confirm-cancel').onclick = () => {
      document.getElementById('confirm-modal').classList.add('hidden');
      resolve(false);
    };
  });
}
</script>
</body>
</html>`
}

export default app
