const $ = id => document.getElementById(id);
const ui = Object.fromEntries(['title', 'tools', 'sidebar', 'screen-list', 'screen-total', 'screens-toggle', 'fit', 'actual', 'fullscreen', 'status', 'status-title', 'status-detail', 'viewport', 'screen', 'navigation', 'current-name', 'current-size', 'previous', 'next', 'position'].map(id => [id, $(id)]));
let manifest, index = 0, actual = false, generation = 0;
const narrow = () => matchMedia('(max-width:560px)').matches;
const showList = open => { ui.sidebar.hidden = !open; ui['screens-toggle'].setAttribute('aria-expanded', String(open)); ui['screens-toggle'].setAttribute('aria-label', open ? 'Hide screen list' : 'Show screen list'); resize(); };
function unavailable() {
  generation++;
  manifest = null; document.title = 'Presentation unavailable · Sheet';
  ui.title.textContent = 'Presentation unavailable';
  ui['status-title'].textContent = 'This presentation is unavailable';
  ui['status-detail'].textContent = 'The link may have expired or been revoked. Ask the person who shared it for a new link.';
  for (const element of [ui.tools, ui.sidebar, ui.viewport, ui.navigation]) element.hidden = true;
  ui.status.hidden = false; ui.screen.removeAttribute('src');
}
function resize() {
  if (!manifest || ui.viewport.hidden) return;
  const screen = manifest.screens[index];
  const padding = narrow() ? 32 : matchMedia('(max-width:820px)').matches ? 48 : 64;
  const scale = actual ? 1 : Math.max(.01, Math.min(1, (ui.viewport.clientWidth - padding) / screen.width, (ui.viewport.clientHeight - padding) / screen.height));
  ui.screen.style.width = `${screen.width * scale}px`; ui.screen.style.height = `${screen.height * scale}px`;
}
function showScreen(nextIndex) {
  if (!manifest) return;
  index = Math.max(0, Math.min(manifest.screens.length - 1, nextIndex));
  const screen = manifest.screens[index], current = ++generation;
  ui['current-name'].textContent = screen.name; ui['current-name'].title = screen.name;
  ui['current-size'].textContent = `${screen.width} × ${screen.height}`;
  ui.position.textContent = `${index + 1} / ${manifest.screens.length}`;
  ui.previous.disabled = index === 0; ui.next.disabled = index === manifest.screens.length - 1;
  for (const [i, button] of [...ui['screen-list'].children].entries()) button.setAttribute('aria-current', String(i === index));
  ui.screen.alt = screen.name; ui.screen.classList.add('loading'); ui.viewport.setAttribute('aria-busy', 'true');
  ui.screen.onload = () => { if (current !== generation) return; ui.screen.classList.remove('loading'); ui.viewport.removeAttribute('aria-busy'); resize(); };
  ui.screen.onerror = () => { if (current === generation) unavailable(); };
  ui.screen.src = screen.image; ui.viewport.scrollTo(0, 0); resize();
  ui['screen-list'].children[index]?.scrollIntoView({ block: 'nearest' });
}
function setActual(value) {
  actual = value; ui.actual.setAttribute('aria-pressed', String(value)); ui.fit.setAttribute('aria-pressed', String(!value));
  ui.viewport.scrollTo(0, 0); resize();
}
ui.previous.addEventListener('click', () => showScreen(index - 1));
ui.next.addEventListener('click', () => showScreen(index + 1));
ui.fit.addEventListener('click', () => setActual(false));
ui.actual.addEventListener('click', () => setActual(true));
ui['screens-toggle'].addEventListener('click', () => showList(ui.sidebar.hidden));
ui.fullscreen.disabled = !document.fullscreenEnabled;
ui.fullscreen.addEventListener('click', async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch { /* The browser may decline fullscreen; navigation remains available. */ } });
document.addEventListener('fullscreenchange', () => { ui.fullscreen.setAttribute('aria-label', document.fullscreenElement ? 'Exit fullscreen' : 'Enter fullscreen'); resize(); });
document.addEventListener('keydown', event => {
  if (!manifest || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.target.closest('input,textarea,select,[contenteditable]')) return;
  const next = ({ ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: manifest.screens.length - 1 })[event.key];
  if (next !== undefined) { event.preventDefault(); showScreen(next); }
  else if (event.key === 'Escape' && narrow() && !ui.sidebar.hidden) { showList(false); ui['screens-toggle'].focus(); }
});
new ResizeObserver(resize).observe(ui.viewport);
try {
  const path = /^\/p\/([A-Za-z0-9_-]{43})$/.exec(location.pathname);
  if (!path) throw Error('Invalid presentation');
  const response = await fetch(`/p/${path[1]}/manifest`, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  if (!response.ok) throw Error('Unavailable');
  const result = await response.json();
  if (!result || typeof result.title !== 'string' || !Array.isArray(result.screens) || !result.screens.length || result.screens.length > 100 || !result.screens.every((screen, i) => typeof screen.name === 'string' && Number.isInteger(screen.width) && Number.isInteger(screen.height) && screen.width > 0 && screen.height > 0 && screen.width <= 8192 && screen.height <= 8192 && screen.width * screen.height <= 16_000_000 && screen.image === `/p/${path[1]}/screens/${i}.png`)) throw Error('Invalid presentation');
  manifest = result; document.title = `${manifest.title} · Sheet`; ui.title.textContent = manifest.title; ui.title.title = manifest.title;
  ui['screen-total'].textContent = String(manifest.screens.length);
  for (const [i, screen] of manifest.screens.entries()) {
    const button = document.createElement('button'), number = document.createElement('span'), name = document.createElement('span');
    button.type = 'button'; number.className = 'screen-number'; number.textContent = String(i + 1).padStart(2, '0');
    name.className = 'screen-name'; name.textContent = screen.name; button.append(number, name); button.title = screen.name;
    button.addEventListener('click', () => { showScreen(i); if (narrow()) { showList(false); ui['screens-toggle'].focus(); } });
    ui['screen-list'].append(button);
  }
  ui.status.hidden = true; ui.tools.hidden = false; ui.viewport.hidden = false; ui.navigation.hidden = false;
  showList(!narrow()); showScreen(0);
} catch { unavailable(); }
