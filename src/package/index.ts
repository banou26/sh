import icon from '../../public/sh.svg?raw'

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --text: #14161a;
  --muted: #57606a;
  --accent: #1a66e6;
  --accent-hover: #1557c7;
  --accent-ink: #ffffff;
  --focus: #1a66e6;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1014;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #3b82f6;
    --accent-hover: #2563eb;
    --accent-ink: #ffffff;
    --focus: #60a5fa;
  }
}
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
main {
  box-sizing: border-box;
  min-height: 100vh;
  padding: 24px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 12px;
}
main svg {
  width: 72px;
  height: 72px;
}
h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 600;
}
p {
  margin: 0;
  max-width: 36ch;
  font-size: 14px;
  color: var(--muted);
}
nav {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}
a {
  display: inline-flex;
  align-items: center;
  height: 36px;
  padding: 0 16px;
  border-radius: 6px;
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 14px;
  font-weight: 500;
  text-decoration: none;
  transition: background 120ms;
}
a:hover {
  background: var(--accent-hover);
}
a:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  a {
    transition: none;
  }
}
`

document.documentElement.lang = 'en'
document.title = 'sh'
document.head.insertAdjacentHTML('beforeend', `<style>${CSS}</style>`)
document.body.insertAdjacentHTML(
  'beforeend',
  `<main>${icon.replace('<svg', '<svg aria-hidden="true"')}<h1>sh</h1><p>In-browser Linux shell with FKN WebVPN networking and synced 9p storage.</p><nav><a href="https://sh.fkn.app/" target="_blank" rel="noopener noreferrer">Open sh.fkn.app</a></nav></main>`,
)
