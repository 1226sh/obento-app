// ===== グローバル状態 =====
let allMainMenus = [];
let allSideMenus = [];
let selectedMainIds = new Set();
let selectedSideIds = new Set();
let currentMenuTab = 'main';
let currentStatsDays = 30;

// ===== 初期化 =====
document.addEventListener('DOMContentLoaded', async () => {
  // ナビゲーションに設定タブを追加
  (function() {
    var btn = document.createElement('button');
    btn.className = 'tab-btn flex-1 py-3 txt-sm text-gray-500 flex flex-col items-center gap-1';
    btn.setAttribute('onclick', "showPage('settings')");
    btn.innerHTML = '<i class="fas fa-cog"></i><span>設定</span>';
    document.querySelector('nav .max-w-2xl').appendChild(btn);
  })();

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
  if (document.getElementById(map[size])) {
    document.getElementById(map[size]).classList.add('active');
  }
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
  const notesHtml = record.notes ? '<div><span class="font-bold">メモ：</span>' + record.notes + '</div>' : '';
  document.getElementById('today-preview-content').innerHTML =
    '<div class="txt-base text-gray-600 space-y-1">' +
    '<div><span class="font-bold">メイン：</span>' + (mains.length ? mains.join('、') : '未登録') + '</div>' +
    '<div><span class="font-bold">副菜：</span>' + (sides.length ? sides.join('、') : 'なし') + '</div>' +
    '<div><span class="font-bold">責任者：</span>' + (record.chief_present ? '在席' : '不在') + '</div>' +
    notesHtml +
    '</div>';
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
    const res = await fetch('/api/suggest?chief=' + chiefPresent + '&date=' + today);
    const data = (await res.json()).data;
    let html = '';

    if (!chiefPresent) {
      html += '<div class="bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mb-3 txt-sm text-yellow-700"><i class="fas fa-info-circle mr-1"></i>責任者不在モード：責任者必須メニューを除外して提案しています</div>';
    }

    if (data.main.alerts.length > 0) {
      html += '<div class="mb-4"><div class="flex items-center gap-2 mb-2">' +
        '<span class="text-red-500 font-bold txt-sm">⚠️ 1ヶ月以上提供していないメインメニュー</span>' +
        '<span class="bg-red-100 text-red-600 txt-xs px-2 py-0.5 rounded-full font-bold">' + data.main.alerts.length + '品</span>' +
        '</div><div class="space-y-1">';
      data.main.alerts.forEach(function(m) {
        const label = m.last_served_date ? '最終：' + formatDateJP(m.last_served_date) + '（' + m.days_since_last + '日前）' : '未提供';
        html += '<div class="' + (m.last_served_date ? 'alert-row' : 'never-served') + ' rounded-lg px-3 py-2 flex justify-between items-center gap-2">' +
          '<div class="flex items-center gap-2 flex-wrap">' +
          '<span class="txt-base font-medium">' + m.name + '</span>' +
          (m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : '') +
          '</div>' +
          '<span class="txt-xs text-gray-500 flex-shrink-0">' + label + '</span>' +
          '</div>';
      });
      html += '</div></div>';
    }

    html += '<div class="mb-4"><div class="flex items-center gap-2 mb-2">' +
      '<span class="font-bold txt-sm text-gray-700">💡 おすすめメインメニュー（提供間隔順）</span>' +
      '</div><div class="space-y-1">';
    data.main.suggestions.forEach(function(m, i) {
      const label = m.last_served_date ? m.days_since_last + '日前' : '初回提供チャンス！';
      const bg = i < 3 ? 'bg-orange-50 border border-orange-200' : 'bg-gray-50';
      html += '<div class="' + bg + ' rounded-lg px-3 py-2 flex justify-between items-center gap-2">' +
        '<div class="flex items-center gap-2 flex-wrap">' +
        '<span class="text-orange-400 font-bold txt-sm w-5">' + (i+1) + '</span>' +
        '<span class="txt-base font-medium">' + m.name + '</span>' +
        (m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : '<span class="badge-ok">誰でも可</span>') +
        '</div>' +
        '<span class="txt-xs text-gray-500 flex-shrink-0">' + label + '</span>' +
        '</div>';
    });
    html += '</div></div>';

    if (data.side.alerts.length > 0) {
      html += '<div class="mb-4"><div class="flex items-center gap-2 mb-2">' +
        '<span class="text-green-700 font-bold txt-sm">🥗 1ヶ月以上提供していない副菜</span>' +
        '<span class="bg-green-100 text-green-700 txt-xs px-2 py-0.5 rounded-full font-bold">' + data.side.alerts.length + '品</span>' +
        '</div><div class="space-y-1">';
      data.side.alerts.forEach(function(m) {
        const label = m.last_served_date ? m.days_since_last + '日前' : '未提供';
        html += '<div class="bg-green-50 border border-green-200 rounded-lg px-3 py-2 flex justify-between items-center">' +
          '<span class="txt-base font-medium">' + m.name + '</span>' +
          '<span class="txt-xs text-gray-500">' + label + '</span>' +
          '</div>';
      });
      html += '</div></div>';
    }

    html += '<div class="mb-2"><div class="flex items-center gap-2 mb-2">' +
      '<span class="font-bold txt-sm text-gray-700">🥗 副菜おすすめ（提供間隔順）</span>' +
      '</div><div class="space-y-1">';
    data.side.suggestions.forEach(function(m, i) {
      const label = m.last_served_date ? m.days_since_last + '日前' : '初回提供チャンス！';
      const bg = i < 2 ? 'bg-green-50 border border-green-200' : 'bg-gray-50';
      html += '<div class="' + bg + ' rounded-lg px-3 py-2 flex justify-between items-center">' +
        '<div class="flex items-center gap-2">' +
        '<span class="text-green-500 font-bold txt-sm w-5">' + (i+1) + '</span>' +
        '<span class="txt-base font-medium">' + m.name + '</span>' +
        '</div>' +
        '<span class="txt-xs text-gray-500">' + label + '</span>' +
        '</div>';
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
    json.data.forEach(function(r) {
      const mains = r.main_menus ? r.main_menus.split(',').filter(Boolean) : [];
      const sides = r.side_menus ? r.side_menus.split(',').filter(Boolean) : [];
      const sidesHtml = sides.length ? '<div class="txt-sm text-gray-500"><span class="font-bold">副菜：</span>' + sides.join('、') + '</div>' : '';
      const notesHtml = r.notes ? '<div class="txt-xs text-gray-400 mt-1"><i class="fas fa-comment-alt mr-1"></i>' + r.notes + '</div>' : '';
      html += '<div class="border rounded-xl p-3">' +
        '<div class="flex items-center justify-between mb-1">' +
        '<span class="font-bold txt-base text-gray-700">' + formatDateJP(r.record_date) + '</span>' +
        '<div class="flex items-center gap-2">' +
        '<span class="txt-sm ' + (r.chief_present ? 'text-green-600' : 'text-red-400') + ' font-medium">' + (r.chief_present ? '責任者在席' : '責任者不在') + '</span>' +
        '<button onclick="deleteRecord(' + r.id + ', \'' + r.record_date + '\')" class="text-gray-300 hover:text-red-400 transition-colors p-1"><i class="fas fa-trash txt-sm"></i></button>' +
        '</div></div>' +
        '<div class="txt-sm text-gray-600"><span class="font-bold">メイン：</span>' + (mains.length ? mains.join('、') : '―') + '</div>' +
        sidesHtml + notesHtml +
        '</div>';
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
  document.getElementById('menu-tab-main').textContent = '🍱 メインメニュー';
  document.getElementById('menu-tab-side').textContent = '🥗 副菜';
  document.getElementById('chief-check-wrap').style.display = tab === 'main' ? '' : 'none';
  loadMenuList();
}

async function loadMenuList() {
  const container = document.getElementById('menu-list-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  const res = await fetch('/api/menus?category=' + currentMenuTab + '&active=false');
  const menus = (await res.json()).data;

  document.getElementById('menu-list-title').textContent = currentMenuTab === 'main' ? 'メインメニュー一覧' : '副菜一覧';
  document.getElementById('menu-count').textContent = menus.filter(function(m) { return m.is_active; }).length + '品（有効）';

  if (!menus.length) {
    container.innerHTML = '<p class="text-gray-400 txt-base text-center py-4">メニューがありません</p>';
    return;
  }

  let html = '';
  menus.forEach(function(m, idx) {
    const lastServed = m.last_served_date ? formatDateJP(m.last_served_date) : '未提供';
    const daysLabel = m.days_since_last != null ? m.days_since_last + '日前' : '';
    const isFirst = idx === 0;
    const isLast = idx === menus.length - 1;
    const safeName = m.name.replace(/'/g, "\\'");

    html += '<div class="menu-row ' + (!m.is_active ? 'opacity-40' : '') + '">' +
      // 並び替えボタン
      '<div class="flex flex-col gap-1 flex-shrink-0">' +
      '<button class="move-btn" ' + (isFirst ? 'disabled' : '') + ' onclick="moveMenu(' + m.id + ', \'up\')" title="上へ">' +
      '<i class="fas fa-chevron-up" style="font-size:0.7rem"></i></button>' +
      '<button class="move-btn" ' + (isLast ? 'disabled' : '') + ' onclick="moveMenu(' + m.id + ', \'down\')" title="下へ">' +
      '<i class="fas fa-chevron-down" style="font-size:0.7rem"></i></button>' +
      '</div>' +
      // メニュー情報
      '<div class="flex-1 min-w-0">' +
      '<div class="flex items-center gap-1.5 flex-wrap">' +
      '<span class="txt-base font-bold ' + (!m.is_active ? 'line-through' : '') + '">' + m.name + '</span>' +
      (m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : '') +
      (!m.is_active ? '<span class="txt-xs text-gray-400">（廃止済）</span>' : '') +
      '</div>' +
      '<div class="txt-xs text-gray-400 mt-0.5">最終：' + lastServed + (daysLabel ? '（' + daysLabel + '）' : '') +
      (m.total_served ? '・計' + m.total_served + '回' : '') + '</div>' +
      '</div>' +
      // 操作ボタン
      '<div class="flex gap-1 flex-shrink-0">' +
      '<button onclick=\'openEditModal(' + JSON.stringify(m) + ')\' class="icon-btn bg-gray-100 hover:bg-orange-100 hover:text-orange-500 text-gray-500" title="編集">' +
      '<i class="fas fa-edit txt-sm"></i></button>' +
      '<button onclick="toggleMenuActive(' + m.id + ', ' + m.is_active + ')" class="icon-btn ' +
      (m.is_active ? 'bg-gray-100 hover:bg-yellow-100 hover:text-yellow-600 text-gray-400' : 'bg-green-50 hover:bg-green-100 text-green-500') +
      '" title="' + (m.is_active ? '非表示' : '有効化') + '">' +
      '<i class="fas ' + (m.is_active ? 'fa-eye-slash' : 'fa-eye') + ' txt-sm"></i></button>' +
      '<button onclick="deleteMenu(' + m.id + ', \'' + safeName + '\')" class="icon-btn bg-gray-100 hover:bg-red-100 hover:text-red-500 text-gray-400" title="削除">' +
      '<i class="fas fa-trash txt-sm"></i></button>' +
      '</div></div>';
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
  const ok = await showConfirm('「' + name + '」を削除しますか？\n\n※ 過去の記録がある場合は廃止扱い（非表示）になります');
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
  document.querySelectorAll('#page-stats .flex.gap-2 button').forEach(function(b, i) {
    b.className = 'flex-1 rounded-lg py-2 txt-sm font-bold ' + ([30,60,90][i] === days ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-600');
  });
  const container = document.getElementById('stats-content');
  container.innerHTML = '<div class="flex justify-center py-6"><div class="spinner"></div></div>';
  try {
    const res = await fetch('/api/stats?days=' + days);
    const data = (await res.json()).data;
    const mains = data.filter(function(m) { return m.category === 'main'; }).sort(function(a,b) { return b.served_count - a.served_count; });
    const sides = data.filter(function(m) { return m.category === 'side'; }).sort(function(a,b) { return b.served_count - a.served_count; });
    const maxMain = Math.max.apply(null, mains.map(function(m) { return m.served_count; }).concat([1]));
    const maxSide = Math.max.apply(null, sides.map(function(m) { return m.served_count; }).concat([1]));

    let html = '<p class="txt-xs text-gray-400 mb-3">過去' + days + '日間の集計</p>';
    html += '<h3 class="font-bold text-gray-700 txt-base mb-2">🍱 メインメニュー</h3><div class="space-y-2 mb-5">';
    mains.forEach(function(m) {
      const pct = Math.round((m.served_count / maxMain) * 100);
      const alert = m.days_since_last >= 30 || !m.last_served_date;
      html += '<div>' +
        '<div class="flex justify-between items-center mb-0.5">' +
        '<div class="flex items-center gap-1.5 min-w-0 flex-wrap">' +
        '<span class="txt-sm font-medium ' + (alert ? 'text-red-500' : 'text-gray-700') + '">' + m.name + '</span>' +
        (m.requires_chief ? '<span class="badge-chief">責任者必須</span>' : '') +
        (alert ? '<span class="text-red-400 txt-xs">⚠️1ヶ月超</span>' : '') +
        '</div>' +
        '<span class="txt-sm text-gray-500 ml-2 flex-shrink-0">' + m.served_count + '回</span>' +
        '</div>' +
        '<div class="h-2.5 bg-gray-100 rounded-full overflow-hidden">' +
        '<div class="h-full rounded-full ' + (alert ? 'bg-red-200' : 'bg-orange-400') + '" style="width:' + pct + '%"></div>' +
        '</div></div>';
    });
    html += '</div><h3 class="font-bold text-gray-700 txt-base mb-2">🥗 副菜</h3><div class="space-y-2">';
    sides.forEach(function(m) {
      const pct = Math.round((m.served_count / maxSide) * 100);
      const alert = m.days_since_last >= 30 || !m.last_served_date;
      html += '<div>' +
        '<div class="flex justify-between items-center mb-0.5">' +
        '<span class="txt-sm font-medium ' + (alert ? 'text-red-500' : 'text-gray-700') + '">' + m.name + '</span>' +
        '<span class="txt-sm text-gray-500 ml-2">' + m.served_count + '回</span>' +
        '</div>' +
        '<div class="h-2.5 bg-gray-100 rounded-full overflow-hidden">' +
        '<div class="h-full rounded-full ' + (alert ? 'bg-red-200' : 'bg-green-400') + '" style="width:' + pct + '%"></div>' +
        '</div></div>';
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
  return d.getFullYear() + '年' + (d.getMonth()+1) + '月' + d.getDate() + '日(' + ['日','月','火','水','木','金','土'][d.getDay()] + ')';
}

function showToast(msg, type) {
  type = type || 'success';
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 px-5 py-3 rounded-xl txt-base shadow-lg z-50 transition-all ' +
    (type === 'error' ? 'bg-red-500 text-white' : type === 'warn' ? 'bg-yellow-500 text-white' : 'bg-gray-800 text-white');
  toast.classList.remove('hidden');
  setTimeout(function() { toast.classList.add('hidden'); }, 3000);
}

// カスタム確認ダイアログ
function showConfirm(msg) {
  return new Promise(function(resolve) {
    document.getElementById('confirm-msg').textContent = msg;
    document.getElementById('confirm-modal').classList.remove('hidden');
    document.getElementById('confirm-ok').onclick = function() {
      document.getElementById('confirm-modal').classList.add('hidden');
      resolve(true);
    };
    document.getElementById('confirm-cancel').onclick = function() {
      document.getElementById('confirm-modal').classList.add('hidden');
      resolve(false);
    };
  });
}
