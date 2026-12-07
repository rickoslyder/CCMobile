(function () {
  try {
    var settings = JSON.parse(localStorage.getItem('ccm-settings') || '{}');
    var theme = settings && typeof settings.theme === 'string' ? settings.theme : 'system';
    var isDark =
      theme === 'dark' ||
      (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (isDark) {
      document.documentElement.classList.add('dark');
    }
  } catch (e) {
    document.documentElement.classList.add('dark');
  }
})();
