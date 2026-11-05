(() => {
  const form = document.getElementById('wm2-ai-form');
  if (!form) return;
  const modal = document.getElementById('wm2-plan-source-modal');
  const settingsOnly = form.dataset.settingsOnly === 'true';
  const mealTypes = ['breakfast', 'lunch', 'dinner'];
  const status = document.getElementById('wm2-ai-status');
  const preview = document.getElementById('wm2-ai-preview');
  const fields = ['energyMin', 'energyMax', 'lipidMax', 'proteinMin', 'carbohydrateMax'];
  let dirty = false;
  let busy = false;
  let configured = false;
  let draftToken = '';
  const scope = () => ({ groupId: window.weekMenuData?.currentGroupId || '', weekStart: window.weekMenuData?.weekStartISO || '',
    ...(modal?.dataset.replacePlanId ? { replacePlanId: modal.dataset.replacePlanId } : {}) });
  const settings = () => ({
    preference: form.elements.preference.value,
    mealPreferences: Object.fromEntries(mealTypes.map(meal => [meal, form.elements[`${meal}Preference`].value])),
    mode: form.elements.mode.value,
    targets: Object.fromEntries(fields.map(key => [key, form.elements[key].value]))
  });
  async function request(path, body) {
    const response = await fetch(`${path === 'settings' ? '/users/ai-menu' : '/users/week-menu/ai'}/${path}`, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(path === 'preview' ? { ...body, progressStream: true } : body) } : {})
    });
    if (response.headers?.get('content-type')?.includes('application/x-ndjson')) {
      if (!response.ok || !response.body) throw new Error('AI提案の通信を開始できませんでした。再度お試しください。');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let result;
      const parseLine = line => {
        if (!line.trim()) return;
        const event = JSON.parse(line);
        if (event.type === 'error') throw new Error(event.error || 'AI提案を作成できませんでした。');
        if (event.type === 'result') result = event.data;
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            parseLine(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
          }
          if (done) { if (buffer) parseLine(buffer); break; }
        }
      } finally { reader.releaseLock(); }
      if (!result?.success) throw new Error('AI提案の通信が途中で切れました。時間をおいて再度お試しください。');
      return result;
    }
    const json = await response.json().catch(() => null);
    if (!response.ok) throw new Error(json?.error || (response.status === 503 || response.status === 504
      ? 'サーバーから応答がありません。Herokuのタイムアウトや稼働状況を確認してください。'
      : `処理に失敗しました（HTTP ${response.status || '不明'}）。再読み込みしてお試しください。`));
    if (!json) throw new Error('正常な応答を受信できませんでした。ログイン状態を確認し、再読み込みしてください。');
    return json;
  }
  function setBusy(value) {
    busy = value;
    if (modal) modal.dataset.aiBusy = String(value);
    (modal || form).querySelectorAll('button, input, textarea, select').forEach(element => { element.disabled = value; });
    form.querySelector('[type="submit"]').disabled = value || (!settingsOnly && !configured);
  }
  function clearDraft() {
    draftToken = '';
    preview?.replaceChildren(); preview?.classList.add('hidden');
  }
  const changed = () => { dirty = true; clearDraft(); };
  form.addEventListener('input', changed);
  form.addEventListener('change', changed);
  function append(parent, tag, text, className = '') {
    const element = document.createElement(tag); element.textContent = text; element.className = className;
    parent.appendChild(element); return element;
  }
  function renderPreview(json) {
    clearDraft(); draftToken = json.token;
    append(preview, 'h4', 'AIによる週間献立の提案', 'font-bold text-emerald-900');
    append(preview, 'p', json.summary, 'my-2 text-sm whitespace-pre-wrap');
    const t = json.targets;
    const strict = json.mode === 'strict';
    const targets = [];
    if (t.energyMin !== null) targets.push(`カロリー ${t.energyMin} kcal以上`);
    if (t.energyMax !== null) targets.push(`カロリー ${t.energyMax} kcal以下`);
    if (t.lipidMax !== null) targets.push(`脂質 ${t.lipidMax} g以下`);
    if (t.proteinMin !== null) targets.push(`たんぱく質 ${t.proteinMin} g以上`);
    if (t.carbohydrateMax !== null) targets.push(`炭水化物 ${t.carbohydrateMax} g以下`);
    append(preview, 'p', strict ? `1人・1日の目標：${targets.join(' ／ ')}。7日すべて達成。` : '料理名・食材・調理法から要望に合う傾向を判断した提案です。栄養目標の数値達成は検証していません。', 'text-sm');
    if (!strict && targets.length) append(preview, 'p', `参考目標：${targets.join(' ／ ')}`, 'mt-2 text-xs');
    for (const warning of json.warnings || []) append(preview, 'p', warning, 'mt-2 text-xs text-amber-800');
    append(preview, 'p', `データ不足・候補区分により対象外：${json.unavailableCount}件 ／ 要望により除外：${json.excludedCount}件`, 'mt-2 text-xs text-gray-600');
    const scroll = append(preview, 'div', '', 'mt-3 overflow-x-auto');
    const table = append(scroll, 'table', '', 'w-full text-xs');
    const head = append(append(table, 'thead', ''), 'tr', '');
    ['曜日', '食事', '献立', 'kcal', '脂質 g', 'たんぱく質 g', '炭水化物 g'].forEach(label => append(head, 'th', label, 'p-2 text-left whitespace-nowrap'));
    const body = append(table, 'tbody', '');
    const numbers = (row, n) => ['energy', 'lipid', 'protein', 'carbohydrate'].forEach(key => append(row, 'td', n ? Number(n[key]).toFixed(1) : '未計算', 'p-2 text-right whitespace-nowrap'));
    for (const day of json.days) {
      const weekday = ['月', '火', '水', '木', '金', '土', '日'][day.dayIndex];
      for (const meal of day.meals) {
        const row = append(body, 'tr', '', 'border-b');
        append(row, 'td', weekday, 'p-2');
        append(row, 'td', { breakfast: '朝食', lunch: '昼食', dinner: '夕食' }[meal.mealType], 'p-2 whitespace-nowrap');
        append(row, 'td', meal.names.join('・'), 'p-2 min-w-[12rem]'); numbers(row, meal.nutrition);
      }
      const total = append(body, 'tr', '', 'bg-emerald-50 font-semibold');
      const label = append(total, 'td', `${weekday} 合計${strict ? '（目標達成）' : ''}`, 'p-2'); label.colSpan = 3;
      numbers(total, day.nutrition);
    }
    append(preview, 'p', strict ? '表示値は小数1桁に丸めています。達成判定は丸める前の計算値で行います。分量は各料理の1人分です。' : '栄養値はデータが揃う料理のみ表示します。材料や換算が不足する料理・その料理を含む食事の合計は未計算です。未計算を0として合算しません。', 'mt-3 text-xs text-gray-600');
    const apply = append(preview, 'button', modal?.dataset.replacePlanId ? 'この提案で現在のPLANを置き換える' : 'この提案でPLANを作成', 'mt-3 rounded bg-emerald-700 px-4 py-2 text-sm font-bold text-white');
    apply.type = 'button';
    apply.addEventListener('click', async () => {
      if (busy || !draftToken) return;
      if (window.weekMenuLoading?.start('ai-apply') === false) return;
      setBusy(true); status.textContent = '最新のデータで再検証し、PLANを保存しています…';
      try {
        const result = await request('apply', { ...scope(), token: draftToken });
        const url = new URL(window.location.href); url.searchParams.set('plan', result.planId);
        window.location.assign(url.toString());
      } catch (error) { status.textContent = error.message; setBusy(false); window.weekMenuLoading?.end('ai-apply'); }
    });
    preview.classList.remove('hidden'); preview.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (settingsOnly) return saveSettings();
    if (busy || !configured || !form.reportValidity()) return;
    if (window.weekMenuLoading?.start('ai-preview') === false) return;
    const body = { ...scope(), ...settings() };
    setBusy(true); clearDraft(); status.textContent = '要望を登録し、AIで候補を評価して週間献立を作成しています。数分かかる場合があります…';
    try {
      const json = await request('preview', body); renderPreview(json);
      status.textContent = '提案ができました。下の献立と栄養値を確認して採用してください。';
    } catch (error) { status.textContent = error.message; }
    finally { setBusy(false); window.weekMenuLoading?.end('ai-preview'); }
  });
  async function saveSettings() {
    if (busy || !form.reportValidity()) return;
    const body = settings(); setBusy(true);
    try { await request('settings', body); status.textContent = '要望・栄養目標を登録しました。'; }
    catch (error) { status.textContent = error.message; }
    finally { setBusy(false); }
  }
  document.getElementById('wm2-ai-save-settings').addEventListener('click', saveSettings);
  setBusy(false);
  const loadSettings = () => request('settings').then(json => {
    configured = json.configured;
    if (busy || window.weekMenuLoading?.isBusy()) return;
    if (!dirty) {
      form.elements.preference.value = json.settings.preference || '';
      form.elements.mode.value = json.settings.mode || 'preference';
      mealTypes.forEach(meal => { form.elements[`${meal}Preference`].value = json.settings.mealPreferences?.[meal] || ''; });
      fields.forEach(key => { form.elements[key].value = json.settings.targets?.[key] ?? ''; });
    }
    status.textContent = settingsOnly ? '登録内容は次のAI提案から使われます。' : configured ? '登録済みの要望・目標を再利用できます。' : 'AI接続が未設定です。要望・目標の登録はできます。管理者に接続設定を依頼してください。';
    setBusy(false);
  }).catch(error => { status.textContent = error.message; });
  loadSettings();
  modal?.addEventListener('plan-source:opened', () => { clearDraft(); if (!dirty && !busy) loadSettings(); });
  window.addEventListener?.('pageshow', event => { if (event.persisted && busy) setBusy(false); });
})();
