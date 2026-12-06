/*
 * Runs before the app bundle (external because CSP blocks inline scripts).
 * Sets the palette family and resolved OS appearance on <html> so the first
 * paint is already correct — no flash, no appearance toggle.
 */
(function () {
  var root = document.documentElement
  var THEME_KEY = "ofo.theme"
  var media = window.matchMedia("(prefers-color-scheme: light)")

  function readTheme() {
    try {
      return localStorage.getItem(THEME_KEY) === "neutral" ? "neutral" : "violet"
    } catch (error) {
      return "violet"
    }
  }

  function scheme() {
    return media.matches ? "light" : "dark"
  }

  function apply() {
    root.setAttribute("data-theme", readTheme())
    root.setAttribute("data-scheme", scheme())
  }

  apply()

  var onChange = function () {
    root.setAttribute("data-scheme", scheme())
  }

  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange)
  } else if (typeof media.addListener === "function") {
    media.addListener(onChange)
  }
})()
