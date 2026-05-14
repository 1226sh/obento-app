-- メニューマスタ（メインメニュー）
CREATE TABLE IF NOT EXISTS menus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,                          -- メニュー名
  category TEXT NOT NULL DEFAULT 'main',       -- 'main' or 'side'
  requires_chief INTEGER NOT NULL DEFAULT 0,   -- 責任者必須フラグ (0=不要, 1=必須)
  notes TEXT,                                  -- 備考
  is_active INTEGER NOT NULL DEFAULT 1,        -- 有効フラグ
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 日次メニュー記録
CREATE TABLE IF NOT EXISTS daily_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_date TEXT NOT NULL,                   -- 提供日 (YYYY-MM-DD)
  chief_present INTEGER NOT NULL DEFAULT 1,    -- 責任者在席 (0=不在, 1=在席)
  notes TEXT,                                  -- 当日メモ
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 日次メニュー明細（その日のメニュー構成）
CREATE TABLE IF NOT EXISTS daily_menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL,                  -- daily_records.id
  menu_id INTEGER NOT NULL,                    -- menus.id
  item_type TEXT NOT NULL DEFAULT 'main',      -- 'main' or 'side'
  sort_order INTEGER DEFAULT 0,
  FOREIGN KEY (record_id) REFERENCES daily_records(id) ON DELETE CASCADE,
  FOREIGN KEY (menu_id) REFERENCES menus(id)
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_daily_records_date ON daily_records(record_date);
CREATE INDEX IF NOT EXISTS idx_daily_menu_items_record ON daily_menu_items(record_id);
CREATE INDEX IF NOT EXISTS idx_daily_menu_items_menu ON daily_menu_items(menu_id);
CREATE INDEX IF NOT EXISTS idx_menus_category ON menus(category);
