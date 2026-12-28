// What the pages for people share (src/page.ts, src/share.ts,
// src/signin-pages.ts).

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

/** A sentence to give one's agent, in a box with a button that copies it. */
export const COPY_STYLE = `.start { padding: clamp(1.4rem, 5vw, 3rem); border-radius: 2rem; border-bottom-left-radius: .3rem; background: var(--you); color: var(--on-you); }
.start h2 { margin-top: 0; }
.start :focus-visible { outline-color: var(--on-you); }
.line { max-width: none; margin: 1.25rem 0; font-size: clamp(1.15rem, 4vw, 2.1rem); font-weight: 700; line-height: 1.25; overflow-wrap: anywhere; text-wrap: balance; }
.copy { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; margin-bottom: 1.25rem; }
.copy:not(:has(button:not([hidden]))) { display: none; }
.start button { min-height: 0; width: auto; padding: .7rem 1.4rem; border: 0; border-radius: 2rem; background: var(--on-you); color: var(--you); font: inherit; font-weight: 700; cursor: pointer; }
.start button[hidden] { display: none; }
`

// Without JavaScript the button stays hidden: the sentence can still be
// selected by hand.
export const COPY_SCRIPT = `
const button = document.querySelector('.copy button')
const line = document.querySelector('#line')
const status = document.querySelector('[role=status]')
button.hidden = false
button.addEventListener('click', async () => {
  status.textContent = ''
  try {
    await navigator.clipboard.writeText(line.textContent)
    status.textContent = 'Copied. Now paste it to your agent.'
  } catch {
    getSelection().selectAllChildren(line)
    status.textContent = 'Your browser blocked copying. The sentence is selected, so you can copy it yourself.'
  }
})
`
