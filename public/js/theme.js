/* ThumbGate light/dark switch. One shared setting for the page and the videos:
   attribute data-theme="light"|"dark" on <html>, saved in localStorage "thumbgate-theme",
   and a "thumbgate:themechange" event on document with detail.theme. New visitors start in light. */
(function () {
  var KEY = 'thumbgate-theme';
  var root = document.documentElement;
  function current() { return root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; }
  function paint(theme) {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      b.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
      b.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      var label = b.querySelector('[data-theme-label]');
      if (label) label.textContent = theme === 'dark' ? 'Light' : 'Dark';
    }
  }
  function set(theme, save) {
    theme = theme === 'dark' ? 'dark' : 'light';
    root.setAttribute('data-theme', theme);
    if (save) { try { localStorage.setItem(KEY, theme); } catch (e) {} }
    paint(theme);
    document.dispatchEvent(new CustomEvent('thumbgate:themechange', { detail: { theme: theme } }));
  }
  window.thumbgateTheme = { get: current, set: function (t) { set(t, true); } };
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-theme-toggle]') : null;
    if (t) set(current() === 'dark' ? 'light' : 'dark', true);
  });
  window.addEventListener('storage', function (e) {
    if (e.key === KEY && e.newValue) set(e.newValue, false);
  });
  paint(current());
})();
