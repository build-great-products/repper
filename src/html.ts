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
  --page: #a63f1c; --ink: #ffffff; --soft: #ffe3d8; --card: #863013;
  --you: #c9e4f5; --on-you: #14303f; --sam: #ffffff; --on-sam: #7d2c10;
  --sam-name: #ffffff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #2a120a; --ink: #fdf1ec; --soft: #e2c0b2; --card: #4a2112;
    --you: #c9e4f5; --on-you: #14303f; --sam: #ffffff; --on-sam: #7d2c10;
    --sam-name: #ffffff;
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
