// Light/dark theme for the mockup pages. Loaded blocking in <head> so the right
// theme is set before first paint. Astabyte UI switches on `class="dark"` on <html>.
// Any element with [data-theme-toggle] flips the theme; the choice is kept per browser.
(function () {
  var KEY = "wondr-mock-theme";
  var root = document.documentElement;
  function apply(theme) {
    root.classList.toggle("dark", theme === "dark");
  }
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { /* storage blocked */ }
  var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  apply(saved === "light" || saved === "dark" ? saved : prefersDark ? "dark" : "light");

  document.addEventListener("click", function (ev) {
    var target = ev.target;
    var btn = target && target.closest ? target.closest("[data-theme-toggle]") : null;
    if (!btn) return;
    var next = root.classList.contains("dark") ? "light" : "dark";
    apply(next);
    try { localStorage.setItem(KEY, next); } catch (e) { /* storage blocked */ }
  });
})();
