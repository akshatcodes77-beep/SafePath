// Light / dark theme. Runs in <head> so the page never flashes the wrong colours.
(function () {
  'use strict';
  var KEY = 'safepath.theme';
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (_) {}
  var dark = saved ? saved === 'dark' : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  function apply(isDark) {
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    var m = document.querySelector('meta[name=theme-color]');
    if (m) m.setAttribute('content', isDark ? '#000000' : '#000000');
    var b = document.getElementById('theme-btn');
    if (b) { b.textContent = isDark ? '☀️' : '🌙'; b.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode'); b.title = b.getAttribute('aria-label'); }
  }
  apply(dark);
  // Ripple on buttons (works for every page that loads this file)
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.primary-button, .small-button, .secondary-button, .nav-button, .ghost-nav, .tab, .seg');
    if (!b || b.disabled) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var r = b.getBoundingClientRect(), d = Math.max(r.width, r.height) * 2;
    var s = document.createElement('span');
    s.className = 'ripple';
    s.style.cssText = 'width:' + d + 'px;height:' + d + 'px;left:' + (e.clientX - r.left - d / 2) + 'px;top:' + (e.clientY - r.top - d / 2) + 'px';
    b.classList.add('ripple-host');
    b.appendChild(s);
    setTimeout(function () { s.remove(); }, 650);
  });
  document.addEventListener('DOMContentLoaded', function () {
    apply(dark);
    var b = document.getElementById('theme-btn');
    if (b) b.addEventListener('click', function () {
      dark = !dark;
      try { localStorage.setItem(KEY, dark ? 'dark' : 'light'); } catch (_) {}
      apply(dark);
    });
  });
})();
