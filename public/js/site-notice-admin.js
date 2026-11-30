// お知らせ管理画面（menu-service の共通管理 / chounaikai のシステム管理で共通）
// <div id="sn-admin" data-api="/admin/common/api" data-csrf="..."> の中に描画する。
(function () {
  var root = document.getElementById('sn-admin');
  if (!root) return;
  var api = root.getAttribute('data-api');
  var csrf = root.getAttribute('data-csrf') || '';
  var state = { notices: [], settings: { intervalSeconds: 5 }, target: null, editing: null };
  var $ = function (selector) { return root.querySelector(selector); };
  var esc = function (value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var fmt = function (value) { return new Date(value).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); };
  // <input type="datetime-local"> 用（ブラウザの現地時刻）
  var toLocalInput = function (value) {
    var d = new Date(value); var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  var statusLabel = { active: ['表示中', 'is-active'], scheduled: ['予定', 'is-scheduled'], ended: ['終了', 'is-ended'] };

  root.innerHTML =
    '<div class="sn-toolbar"><div><h2 class="sn-title">お知らせ一覧</h2><p class="sn-hint">行を右クリック（スマートフォンは長押し）すると編集・削除を選べます。</p></div>' +
    '<button type="button" class="sn-button sn-primary" data-action="new">＋ 新規追加</button></div>' +
    '<form class="sn-settings"><label>複数のお知らせの切り替え時間 <input type="number" name="intervalSeconds" min="2" max="60" step="1" required> 秒</label>' +
    '<button type="submit" class="sn-button">保存</button><span class="sn-settings-status" role="status"></span></form>' +
    '<div class="sn-table-wrap"><table class="sn-table"><thead><tr><th>状態</th><th>内容</th><th>表示開始</th><th>表示終了</th></tr></thead><tbody></tbody></table></div>' +
    '<div class="sn-menu" role="menu" hidden><button type="button" role="menuitem" data-action="edit">編集</button><button type="button" role="menuitem" data-action="delete" class="sn-danger">削除</button></div>' +
    '<dialog class="sn-dialog"><form method="dialog" class="sn-form">' +
    '<h3 class="sn-dialog-title"></h3>' +
    '<label>お知らせの内容<textarea name="content" rows="5" maxlength="1000" required></textarea></label>' +
    '<div class="sn-row"><label>表示開始日時<input type="datetime-local" name="startsAt" required></label><label>表示終了日時<input type="datetime-local" name="endsAt" required></label></div>' +
    '<p class="sn-error" role="alert"></p>' +
    '<div class="sn-actions"><button type="button" class="sn-button" data-action="cancel">キャンセル</button><button type="submit" class="sn-button sn-primary">保存</button></div>' +
    '</form></dialog>';

  var menu = $('.sn-menu'), dialog = $('.sn-dialog'), form = $('.sn-form'), tbody = $('tbody');

  function request(method, path, body) {
    var headers = { 'Accept': 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (csrf) headers['X-CSRF-Token'] = csrf;
    return fetch(api + path, { method: method, headers: headers, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined })
      .then(function (res) {
        if (res.status === 204) return null;
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error(data.error || '処理に失敗しました。');
          return data;
        });
      });
  }

  function render() {
    tbody.innerHTML = state.notices.length ? state.notices.map(function (n) {
      var s = statusLabel[n.status] || statusLabel.ended;
      return '<tr tabindex="0" data-id="' + esc(n.id) + '"><td><span class="sn-badge ' + s[1] + '">' + s[0] + '</span></td>' +
        '<td class="sn-content">' + esc(n.content) + '</td><td class="sn-date">' + fmt(n.startsAt) + '</td><td class="sn-date">' + fmt(n.endsAt) + '</td></tr>';
    }).join('') : '<tr><td colspan="4" class="sn-empty">お知らせはまだありません。「＋ 新規追加」から登録してください。</td></tr>';
    form.ownerDocument && (root.querySelector('[name="intervalSeconds"]').value = state.settings.intervalSeconds);
  }

  function load() {
    return request('GET', '/notices').then(function (data) {
      state.notices = data.notices || []; state.settings = data.settings || state.settings; render();
    }).catch(function (error) { tbody.innerHTML = '<tr><td colspan="4" class="sn-empty">' + esc(error.message) + '</td></tr>'; });
  }

  function openForm(notice) {
    state.editing = notice || null;
    $('.sn-dialog-title').textContent = notice ? 'お知らせを編集' : 'お知らせを新規追加';
    var start = notice ? new Date(notice.startsAt) : new Date();
    var end = notice ? new Date(notice.endsAt) : new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
    if (!notice) start.setSeconds(0, 0);
    form.content.value = notice ? notice.content : '';
    form.startsAt.value = toLocalInput(start);
    form.endsAt.value = toLocalInput(end);
    $('.sn-error').textContent = '';
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    form.content.focus();
  }
  function closeForm() { if (dialog.open) dialog.close(); else dialog.removeAttribute('open'); }

  function openMenu(row, x, y) {
    state.target = state.notices.find(function (n) { return n.id === row.getAttribute('data-id'); });
    if (!state.target) return;
    menu.hidden = false;
    var w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - w - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - h - 8)) + 'px';
    menu.querySelector('button').focus();
  }
  function closeMenu() { menu.hidden = true; }

  // 右クリック
  tbody.addEventListener('contextmenu', function (event) {
    var row = event.target.closest('tr[data-id]');
    if (!row) return;
    event.preventDefault();
    openMenu(row, event.clientX, event.clientY);
  });
  // 長押し（タッチ）
  var pressTimer = null, pressed = false;
  tbody.addEventListener('touchstart', function (event) {
    var row = event.target.closest('tr[data-id]');
    if (!row || event.touches.length !== 1) return;
    var touch = event.touches[0];
    pressed = false;
    pressTimer = setTimeout(function () { pressed = true; openMenu(row, touch.clientX, touch.clientY); }, 550);
  }, { passive: true });
  ['touchend', 'touchmove', 'touchcancel'].forEach(function (type) {
    tbody.addEventListener(type, function (event) {
      clearTimeout(pressTimer);
      if (type === 'touchend' && pressed) { event.preventDefault(); pressed = false; }
    });
  });
  // キーボード（Enter / メニューキー / Shift+F10）
  tbody.addEventListener('keydown', function (event) {
    var row = event.target.closest('tr[data-id]');
    if (!row) return;
    if (event.key === 'Enter' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      var rect = row.getBoundingClientRect();
      openMenu(row, rect.left + 24, rect.bottom);
    }
  });
  document.addEventListener('click', function (event) { if (!menu.hidden && !menu.contains(event.target)) closeMenu(); });
  document.addEventListener('keydown', function (event) { if (event.key === 'Escape') closeMenu(); });
  window.addEventListener('scroll', closeMenu, { passive: true });

  root.addEventListener('click', function (event) {
    var button = event.target.closest('[data-action]');
    if (!button) return;
    var action = button.getAttribute('data-action');
    if (action === 'new') openForm(null);
    if (action === 'cancel') closeForm();
    if (action === 'edit') { closeMenu(); openForm(state.target); }
    if (action === 'delete') {
      closeMenu();
      var target = state.target;
      var excerpt = target.content.length > 40 ? target.content.slice(0, 40) + '…' : target.content;
      if (!window.confirm('このお知らせを削除しますか？\n\n「' + excerpt + '」\n\n削除すると元に戻せません。')) return;
      request('DELETE', '/notices/' + encodeURIComponent(target.id)).then(load).catch(function (error) { window.alert(error.message); });
    }
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var start = new Date(form.startsAt.value), end = new Date(form.endsAt.value);
    if (!(end > start)) { $('.sn-error').textContent = '表示終了日時は表示開始日時より後にしてください。'; return; }
    var body = { content: form.content.value, startsAt: start.toISOString(), endsAt: end.toISOString() };
    var submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    (state.editing ? request('PUT', '/notices/' + encodeURIComponent(state.editing.id), body) : request('POST', '/notices', body))
      .then(function () { closeForm(); return load(); })
      .catch(function (error) { $('.sn-error').textContent = error.message; })
      .then(function () { submit.disabled = false; });
  });

  $('.sn-settings').addEventListener('submit', function (event) {
    event.preventDefault();
    var status = $('.sn-settings-status');
    var seconds = Number(event.target.intervalSeconds.value);
    request('PUT', '/notice-settings', { intervalSeconds: seconds })
      .then(function (data) { state.settings = data; status.textContent = '保存しました'; setTimeout(function () { status.textContent = ''; }, 2500); })
      .catch(function (error) { status.textContent = error.message; });
  });

  load();
})();
