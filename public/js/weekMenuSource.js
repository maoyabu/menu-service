(() => {
  const modal = document.getElementById('wm2-plan-source-modal');
  if (!modal) return;
  const regenerate = document.getElementById('wm2-regenerate');
  const auto = modal.querySelector('[data-source-auto]');
  const initialAutoText = auto.innerHTML;
  let running = false;
  const data = () => window.weekMenuData || {};
  const scope = () => ({ groupId: data().currentGroupId, weekStart: data().weekStartISO,
    ...(modal.dataset.replacePlanId ? { replacePlanId: modal.dataset.replacePlanId } : {}) });
  const close = () => { if (!running && modal.dataset.aiBusy !== 'true') modal.classList.add('hidden'); };
  regenerate?.addEventListener('click', () => {
    if (regenerate.disabled || running || window.weekMenuLoading?.isBusy()) return;
    modal.dataset.regenerating = 'true';
    modal.dataset.replacePlanId = data().planId || '';
    document.getElementById('wm2-plan-source-title').textContent = 'この週のメニューを再提案';
    document.getElementById('wm2-plan-source-description').textContent = '自動設定・モデルPLAN・AIによる提案から選んでください。選んだ内容でこの週の献立を置き換えます。AIはプレビューで確認してから採用できます。';
    auto.textContent = '自動設定で再提案する';
    modal.classList.remove('hidden');
    modal.dispatchEvent(new CustomEvent('plan-source:opened'));
    modal.querySelector('[data-source-close]')?.focus();
  });
  const request = async (path, body) => {
    const response = await fetch(`/users/week-menu/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || !json.success) throw new Error(json.error || 'メニューを反映できませんでした。');
    return json;
  };
  const navigate = planId => {
    const url = new URL(window.location.href);
    if (planId) url.searchParams.set('plan', planId);
    window.location.assign(url.toString());
  };
  modal.addEventListener('click', async event => {
    if (event.target.closest('[data-source-close]')) return close();
    const selectedAuto = event.target.closest('[data-source-auto]');
    const template = event.target.closest('[data-apply-template]');
    if ((!selectedAuto && !template) || running || modal.dataset.aiBusy === 'true') return;
    if (window.weekMenuLoading?.start('source') === false) return;
    let navigating = false;
    running = true;
    modal.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      if (template) {
        const result = await request('apply-template', { ...scope(), templateId: template.dataset.applyTemplate });
        navigate(result.planId);
        navigating = true;
      } else if (modal.dataset.regenerating === 'true') {
        const result = await request('regenerate', scope());
        navigate(result.planId);
        navigating = true;
      } else {
        await window.weekMenuAPI?.saveWeekPlanSilently?.();
        if (!data().planId) throw new Error('PLANを保存できませんでした。再度お試しください。');
        const url = new URL(window.location.href); url.searchParams.set('plan', data().planId);
        window.history.replaceState({}, '', url.toString());
        modal.classList.add('hidden');
      }
    } catch (error) { window.weekMenuLoading?.end('source'); alert(error.message); }
    finally {
      running = false;
      modal.querySelectorAll('button').forEach(button => { button.disabled = false; });
      if (modal.dataset.regenerating !== 'true') auto.innerHTML = initialAutoText;
      if (!navigating) window.weekMenuLoading?.end('source');
    }
  });
  window.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
})();
