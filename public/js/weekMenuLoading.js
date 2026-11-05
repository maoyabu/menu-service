(() => {
  const dialog = document.getElementById('wm2-preparing');
  if (!dialog) return;
  let owner = null;
  let previousBusy = null;
  let previousFocus = null;
  dialog.addEventListener('cancel', event => event.preventDefault());
  const finish = () => {
    if (owner === null) return;
    owner = null;
    if (dialog.open) dialog.close();
    if (previousBusy === null) document.body.removeAttribute('aria-busy');
    else document.body.setAttribute('aria-busy', previousBusy);
    if (previousFocus?.isConnected) previousFocus.focus();
  };
  window.weekMenuLoading = {
    isBusy: () => owner !== null,
    start(requester) {
      if (owner !== null) return false;
      previousFocus = document.activeElement;
      previousBusy = document.body.getAttribute('aria-busy');
      dialog.showModal(); // Native modal blocks pointer and keyboard input on the rest of the page.
      owner = requester;
      document.body.setAttribute('aria-busy', 'true');
      dialog.focus();
      return true;
    },
    end(requester) { if (owner === requester) finish(); }
  };
  window.addEventListener('pageshow', event => { if (event.persisted) finish(); });
})();
