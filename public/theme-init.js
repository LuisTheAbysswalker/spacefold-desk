(function () {
  var root = document.documentElement;
  var param = new URLSearchParams(window.location.search).get('sfTheme');
  var isDark =
    param === 'dark'
      ? true
      : param === 'light'
        ? false
        : Boolean(
            window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches,
          );
  if (isDark) {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }

  try {
    var raw = window.localStorage.getItem('spacefold-desk:appearance');
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed.css === 'string' && parsed.css.length > 0 && parsed.css.length < 8192) {
        var style = document.getElementById('sf-appearance-overrides');
        if (!style) {
          style = document.createElement('style');
          style.id = 'sf-appearance-overrides';
          (document.head || root).appendChild(style);
        }
        style.textContent = parsed.css;
      }
    }
  } catch (_) {
    // Ignore storage read errors during pre-hydration
  }
})();
