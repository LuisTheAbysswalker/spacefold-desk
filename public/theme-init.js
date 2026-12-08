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
})();
