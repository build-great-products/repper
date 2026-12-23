// What the pages for people share (src/page.ts, src/signin-pages.ts).

export const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] ?? c,
  )

/** The CSP source that allows exactly this inline style or script. */
export const hashSource = async (text: string) => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`
}

/** The look of every page. Each adds its own to it, in one <style>. */
export const BASE = `
@font-face { font-family: Gabarito; src: url(/fonts/gabarito-latin.woff2) format("woff2"); font-weight: 400 900; font-display: swap; }
:root {
  color-scheme: light dark;
  --page: #ffe07a; --ink: #2b1645; --soft: #5b4470; --card: #fffdf6;
  --you: #4a1f7a; --on-you: #fff; --sam: #ff86b3; --on-sam: #2b1645;
  --sam-name: #b01f5c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #25133c; --ink: #fff3cf; --soft: #cdb9dc; --card: #3b2459;
    --you: #ffd95c; --on-you: #2b1645; --sam: #ff9cc2; --on-sam: #3a0a20;
    --sam-name: #ff9cc2;
  }
}
* { box-sizing: border-box; margin: 0; }
body { background: var(--page); color: var(--ink); font: 400 1.125rem/1.5 Gabarito, ui-rounded, system-ui, sans-serif; }
.wrap { max-width: 62rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; }
.brand { display: flex; align-items: center; gap: .5rem; font-size: 1.4rem; font-weight: 700; }
p { max-width: 58ch; }
a { color: inherit; text-underline-offset: .2em; }
a:focus-visible, button:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
`
