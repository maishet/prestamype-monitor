/**
 * Runs in every tab before the site's own code: the site's animations end at
 * once and never wait for the browser to draw.
 *
 * On Lambda, Chromium seems to stop producing frames now and then (inferred: a
 * local browser with its frames held back shows the same symptoms). Vue removes an
 * element only when its transition has ended, so without frames a closed
 * pop-up stays up, a panel never slides into the viewport, and a sorted or
 * turned page keeps its old rows and its loading row beside the new ones. In
 * the week to 2026-12-14 the sort got stuck in 145 of the 285 scans whose
 * pop-up was slow to close, and in none of the other 109.
 *
 * Durations are zeroed rather than animations removed, so that an element
 * whose animation ends in its visible state still reaches it.
 *
 * Kept as text: the bundler may add helpers to a function that do not exist in
 * the page.
 */
export const STILL_PAGE_SCRIPT = `(() => {
  window.requestAnimationFrame = (callback) =>
    window.setTimeout(() => callback(window.performance.now()), 16);
  window.cancelAnimationFrame = (id) => window.clearTimeout(id);
  try {
    const sheet = new window.CSSStyleSheet();
    sheet.replaceSync(
      "*,*::before,*::after{" +
        "transition-duration:0s!important;transition-delay:0s!important;" +
        "animation-duration:0s!important;animation-delay:0s!important}"
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch {
    // The animations stay; the page works as it did before.
  }
})();`;
