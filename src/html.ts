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
  --sky: #cfe5f5; --ink: #10233d; --soft: #38506d; --card: #fff;
  --you: #c93224; --on-you: #fff; --sam: #176b45; --on-sam: #fff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --sky: #0f2038; --ink: #e8f1fa; --soft: #a9bfd6; --card: #1d3454;
    --you: #ff8b7b; --on-you: #35100b; --sam: #74d3a3; --on-sam: #06281a;
  }
}
* { box-sizing: border-box; margin: 0; }
body { background: var(--sky); color: var(--ink); font: 400 1.125rem/1.5 Gabarito, ui-rounded, system-ui, sans-serif; }
.wrap { max-width: 62rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; }
.brand { display: flex; align-items: center; gap: .5rem; font-size: 1.4rem; font-weight: 700; }
p { max-width: 58ch; }
a { color: inherit; text-underline-offset: .2em; }
a:focus-visible, button:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
`
