-- menusテーブルにsort_orderカラムを追加
ALTER TABLE menus ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

-- 既存データに連番でsort_orderを設定
UPDATE menus SET sort_order = id;
