import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.PORT || 3010);
const API_TOKEN = (process.env.COMPUTER_USE_API_TOKEN || '').trim();
const MAX_SESSIONS = Math.max(1, Math.min(8, Number(process.env.MAX_SESSIONS || 4)));
const IDLE_TIMEOUT_MS = Math.max(60_000, Number(process.env.IDLE_TIMEOUT_MS || 15 * 60_000));
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_RING = 200;
const PRESETS = {
  desktop: { width: 1280, height: 800, isMobile: false, hasTouch: false },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
};

if (!API_TOKEN) {
  console.error('COMPUTER_USE_API_TOKEN is required');
  process.exit(1);
}

let browserPromise = null;
const sessions = new Map();

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage', '--no-sandbox'],
    }).catch((err) => {
      browserPromise = null;
      throw err;
    });
  }
  return browserPromise;
}

function safeTokenEqual(presented) {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(API_TOKEN, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAuthorized(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return false;
  return safeTokenEqual(auth.slice(7).trim());
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 });
  }
}

function pushRing(arr, item) {
  arr.push(item);
  if (arr.length > MAX_RING) arr.splice(0, arr.length - MAX_RING);
}

function clampCoord(val, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) throw Object.assign(new Error('coordinate must be a finite number'), { status: 400 });
  return Math.max(0, Math.min(max, n));
}

function resolveViewport(input) {
  const presetName = input.preset === 'mobile' ? 'mobile' : 'desktop';
  const base = PRESETS[presetName];
  const width = Number.isInteger(input.width) ? Math.max(320, Math.min(1920, input.width)) : base.width;
  const height = Number.isInteger(input.height) ? Math.max(320, Math.min(1200, input.height)) : base.height;
  return {
    preset: input.width || input.height ? 'custom' : presetName,
    width,
    height,
    isMobile: typeof input.isMobile === 'boolean' ? input.isMobile : base.isMobile,
    hasTouch: typeof input.hasTouch === 'boolean' ? input.hasTouch : base.hasTouch,
  };
}

function summarizeSession(s) {
  return {
    id: s.id,
    driver: 'browser',
    url: s.page.url(),
    title: s.lastTitle,
    viewport: { width: s.viewport.width, height: s.viewport.height },
    preset: s.viewport.preset,
    colorScheme: s.colorScheme,
    createdAt: new Date(s.createdAt).toISOString(),
    lastActiveAt: new Date(s.lastActiveAt).toISOString(),
    actionCount: s.actionCount,
    errorCount: s.pageErrors.length + s.networkErrors.length + s.console.filter((c) => c.type === 'error').length,
    lastAction: s.actions.at(-1) ?? null,
    lastPointer: s.lastPointer,
  };
}

async function captureFrame(s, opts = {}) {
  const grid = Boolean(opts.grid);
  const gridStep = Math.max(50, Math.min(400, Number(opts.gridStep || 100)));
  const format = opts.format === 'png' ? 'png' : 'jpeg';
  const quality = format === 'jpeg' ? Math.max(40, Math.min(95, Number(opts.quality || 82))) : undefined;
  const ptr = s.lastPointer;

  if (grid) {
    await s.page.evaluate(({ step, pointer }) => {
      const id = '__quack_cu_grid_overlay__';
      document.getElementById(id)?.remove();
      const c = document.createElement('canvas');
      c.id = id;
      c.width = window.innerWidth;
      c.height = window.innerHeight;
      Object.assign(c.style, {
        position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh',
        pointerEvents: 'none', zIndex: '2147483647',
      });
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.strokeStyle = 'rgba(0, 220, 255, 0.35)';
        ctx.lineWidth = 1;
        ctx.font = 'bold 11px monospace';
        for (let x = step; x < c.width; x += step) {
          ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, c.height); ctx.stroke();
          ctx.fillStyle = 'rgba(0, 0, 0, 0.72)'; ctx.fillRect(x + 2, 2, 30, 14);
          ctx.fillStyle = '#7ef9ff'; ctx.fillText(String(x), x + 4, 13);
        }
        for (let y = step; y < c.height; y += step) {
          ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(c.width, y + 0.5); ctx.stroke();
          ctx.fillStyle = 'rgba(0, 0, 0, 0.72)'; ctx.fillRect(2, y + 2, 30, 14);
          ctx.fillStyle = '#7ef9ff'; ctx.fillText(String(y), 4, y + 13);
        }
        if (pointer) {
          ctx.strokeStyle = 'rgba(255, 80, 80, 0.9)';
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(pointer.x, pointer.y, 7, 0, Math.PI * 2); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(pointer.x - 12, pointer.y); ctx.lineTo(pointer.x + 12, pointer.y); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(pointer.x, pointer.y - 12); ctx.lineTo(pointer.x, pointer.y + 12); ctx.stroke();
        }
      }
      document.documentElement.appendChild(c);
    }, { step: gridStep, pointer: ptr }).catch(() => {});
  }

  try {
    const buf = await s.page.screenshot({ type: format, ...(quality !== undefined && { quality }) });
    s.lastFrame = { data: buf, mimeType: format === 'png' ? 'image/png' : 'image/jpeg', capturedAt: Date.now() };
    return s.lastFrame;
  } finally {
    if (grid) {
      await s.page.evaluate(() => document.getElementById('__quack_cu_grid_overlay__')?.remove()).catch(() => {});
    }
  }
}

async function getDomHints(s) {
  return s.page.evaluate(() => {
    const sel = 'button, a, input, select, textarea, [role="button"], [role="tab"], [role="checkbox"], [role="slider"], canvas';
    const els = Array.from(document.querySelectorAll(sel));
    const out = [];
    for (const el of els) {
      if (out.length >= 80) break;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) continue;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
      const text = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      out.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || undefined,
        text: text || undefined,
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') || undefined,
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        centerX: Math.round(r.left + r.width / 2),
        centerY: Math.round(r.top + r.height / 2),
      });
    }
    return out;
  });
}

async function runSingleAction(s, act) {
  const { page, viewport } = s;
  const type = String(act.type || '');
  switch (type) {
    case 'click':
    case 'double_click':
    case 'right_click': {
      const x = clampCoord(act.x, viewport.width);
      const y = clampCoord(act.y, viewport.height);
      const button = type === 'right_click' ? 'right' : (act.button || 'left');
      const clickCount = type === 'double_click' ? 2 : Math.max(1, Math.min(3, Number(act.clickCount || 1)));
      s.lastPointer = { x, y };
      await page.mouse.click(x, y, { button, clickCount });
      break;
    }
    case 'move': {
      const x = clampCoord(act.x, viewport.width);
      const y = clampCoord(act.y, viewport.height);
      s.lastPointer = { x, y };
      await page.mouse.move(x, y, { steps: Math.max(1, Math.min(30, Number(act.steps || 4))) });
      break;
    }
    case 'pointer_down': {
      const x = clampCoord(act.x, viewport.width);
      const y = clampCoord(act.y, viewport.height);
      s.lastPointer = { x, y };
      await page.mouse.move(x, y);
      await page.mouse.down({ button: act.button || 'left' });
      break;
    }
    case 'pointer_up': {
      const x = act.x !== undefined ? clampCoord(act.x, viewport.width) : s.lastPointer?.x ?? 0;
      const y = act.y !== undefined ? clampCoord(act.y, viewport.height) : s.lastPointer?.y ?? 0;
      s.lastPointer = { x, y };
      await page.mouse.move(x, y);
      await page.mouse.up({ button: act.button || 'left' });
      break;
    }
    case 'drag': {
      const fx = clampCoord(act.fromX, viewport.width);
      const fy = clampCoord(act.fromY, viewport.height);
      const tx = clampCoord(act.toX, viewport.width);
      const ty = clampCoord(act.toY, viewport.height);
      const steps = Math.max(4, Math.min(40, Number(act.steps || 12)));
      const durationMs = Math.max(0, Math.min(3000, Number(act.durationMs || 250)));
      await page.mouse.move(fx, fy);
      await page.mouse.down();
      for (let i = 1; i <= steps; i++) {
        const nx = fx + ((tx - fx) * i) / steps;
        const ny = fy + ((ty - fy) * i) / steps;
        await page.mouse.move(nx, ny);
        if (durationMs > 0) await page.waitForTimeout(Math.round(durationMs / steps));
      }
      await page.mouse.up();
      s.lastPointer = { x: tx, y: ty };
      break;
    }
    case 'hold': {
      const x = clampCoord(act.x, viewport.width);
      const y = clampCoord(act.y, viewport.height);
      const durationMs = Math.max(50, Math.min(5000, Number(act.durationMs || 400)));
      s.lastPointer = { x, y };
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(durationMs);
      await page.mouse.up();
      break;
    }
    case 'scroll': {
      const x = act.x !== undefined ? clampCoord(act.x, viewport.width) : Math.round(viewport.width / 2);
      const y = act.y !== undefined ? clampCoord(act.y, viewport.height) : Math.round(viewport.height / 2);
      s.lastPointer = { x, y };
      await page.mouse.move(x, y);
      await page.mouse.wheel(Number(act.deltaX || 0), Number(act.deltaY || 0));
      break;
    }
    case 'type': {
      const text = String(act.text ?? '');
      const delay = Math.max(0, Math.min(100, Number(act.delayMs || 15)));
      await page.keyboard.type(text, { delay });
      break;
    }
    case 'press': {
      const key = String(act.key || '');
      if (!key) throw Object.assign(new Error('press requires key'), { status: 400 });
      await page.keyboard.press(key);
      break;
    }
    case 'key_hold': {
      const key = String(act.key || '');
      if (!key) throw Object.assign(new Error('key_hold requires key'), { status: 400 });
      const durationMs = Math.max(50, Math.min(5000, Number(act.durationMs || 300)));
      await page.keyboard.down(key);
      await page.waitForTimeout(durationMs);
      await page.keyboard.up(key);
      break;
    }
    case 'wait': {
      const ms = Math.max(0, Math.min(10_000, Number(act.ms || 500)));
      await page.waitForTimeout(ms);
      break;
    }
    case 'navigate': {
      const url = String(act.url || '').trim();
      if (!/^https?:\/\//.test(url)) throw Object.assign(new Error('navigate requires http(s) url'), { status: 400 });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await page.waitForTimeout(300);
      break;
    }
    case 'reload': {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
      await page.waitForTimeout(300);
      break;
    }
    default:
      throw Object.assign(new Error(`unsupported action type "${type}"`), { status: 400 });
  }
  s.actionCount += 1;
  s.lastActiveAt = Date.now();
  pushRing(s.actions, { at: new Date().toISOString(), ...act });
}

async function closeSession(id) {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  await s.context.close().catch(() => {});
  return true;
}

async function openSession(body) {
  const id = typeof body.id === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(body.id) ? body.id : `cu-${randomUUID().slice(0, 8)}`;
  const url = String(body.url || '').trim();
  if (!/^https?:\/\//.test(url)) throw Object.assign(new Error('url must start with http:// or https://'), { status: 400 });

  if (sessions.has(id)) await closeSession(id);
  if (sessions.size >= MAX_SESSIONS) {
    throw Object.assign(new Error(`maximum concurrent sessions (${MAX_SESSIONS}) reached; close one first`), { status: 429 });
  }

  const viewport = resolveViewport(body);
  const colorScheme = body.colorScheme === 'light' ? 'light' : 'dark';
  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.isMobile,
    hasTouch: viewport.hasTouch,
    colorScheme,
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();

  const s = {
    id,
    context,
    page,
    viewport,
    colorScheme,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    lastTitle: '',
    actionCount: 0,
    lastPointer: null,
    lastFrame: null,
    console: [],
    pageErrors: [],
    networkErrors: [],
    actions: [],
  };

  page.on('console', (msg) => {
    pushRing(s.console, { at: new Date().toISOString(), type: msg.type(), text: msg.text().slice(0, 500) });
  });
  page.on('pageerror', (err) => {
    pushRing(s.pageErrors, { at: new Date().toISOString(), message: String(err?.message || err).slice(0, 500), stack: String(err?.stack || '').slice(0, 1200) });
  });
  page.on('requestfailed', (req) => {
    pushRing(s.networkErrors, { at: new Date().toISOString(), url: req.url(), method: req.method(), failure: req.failure()?.errorText || 'failed' });
  });
  page.on('response', (resp) => {
    if (resp.status() >= 400) {
      pushRing(s.networkErrors, { at: new Date().toISOString(), url: resp.url(), method: resp.request().method(), status: resp.status() });
    }
  });

  sessions.set(id, s);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    const settleMs = Math.max(100, Math.min(5000, Number(body.waitMs ?? 500)));
    await page.waitForTimeout(settleMs);
    s.lastTitle = await page.title().catch(() => '');
    const frame = await captureFrame(s, { grid: body.grid, gridStep: body.gridStep, format: body.format });
    const domHints = await getDomHints(s).catch(() => []);
    return {
      session: summarizeSession(s),
      screenshot: { mimeType: frame.mimeType, base64: frame.data.toString('base64') },
      domHints,
      recentErrors: {
        consoleErrors: s.console.filter((c) => c.type === 'error'),
        pageErrors: s.pageErrors,
        networkErrors: s.networkErrors,
      },
    };
  } catch (err) {
    await closeSession(id);
    throw err;
  }
}

const reaper = setInterval(() => {
  const cutoff = Date.now() - IDLE_TIMEOUT_MS;
  for (const [id, s] of sessions.entries()) {
    if (s.lastActiveAt < cutoff) void closeSession(id);
  }
}, 30_000);
reaper.unref();

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const method = req.method || 'GET';

    if (method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, driver: 'playwright', activeSessions: sessions.size, maxSessions: MAX_SESSIONS });
    }
    if (!isAuthorized(req)) return sendJson(res, 401, { error: 'unauthorized' });

    if (method === 'GET' && url.pathname === '/sessions') {
      return sendJson(res, 200, { sessions: [...sessions.values()].map(summarizeSession), maxSessions: MAX_SESSIONS });
    }
    if (method === 'POST' && url.pathname === '/sessions') {
      const body = await readJson(req);
      return sendJson(res, 201, await openSession(body));
    }

    const match = /^\/sessions\/([^/]+)(\/action|\/screenshot|\/logs|\/dom-hint)?$/.exec(url.pathname);
    if (!match) return sendJson(res, 404, { error: 'not found' });
    const id = decodeURIComponent(match[1]);
    const sub = match[2] || '';
    const s = sessions.get(id);
    if (!s) return sendJson(res, 404, { error: `session "${id}" not found` });

    if (method === 'DELETE' && !sub) {
      await closeSession(id);
      return sendJson(res, 200, { ok: true, closed: id });
    }
    if (method === 'GET' && sub === '/logs') {
      return sendJson(res, 200, {
        session: summarizeSession(s),
        console: s.console,
        pageErrors: s.pageErrors,
        networkErrors: s.networkErrors,
        actions: s.actions,
      });
    }
    if (method === 'GET' && sub === '/dom-hint') {
      s.lastActiveAt = Date.now();
      return sendJson(res, 200, { session: summarizeSession(s), elements: await getDomHints(s) });
    }
    if (method === 'GET' && sub === '/screenshot') {
      const live = url.searchParams.get('fresh') !== 'false';
      const grid = url.searchParams.get('grid') === 'true';
      const gridStep = url.searchParams.get('gridStep');
      const format = url.searchParams.get('format') || 'jpeg';
      const frame = live || !s.lastFrame
        ? await captureFrame(s, { grid, gridStep, format })
        : s.lastFrame;
      if (url.searchParams.get('encoding') === 'base64') {
        return sendJson(res, 200, { session: summarizeSession(s), screenshot: { mimeType: frame.mimeType, base64: frame.data.toString('base64') } });
      }
      res.writeHead(200, { 'content-type': frame.mimeType, 'content-length': frame.data.length, 'cache-control': 'no-store' });
      return res.end(frame.data);
    }
    if (method === 'POST' && sub === '/action') {
      const body = await readJson(req);
      const list = Array.isArray(body.actions) ? body.actions : body.type ? [body] : [];
      if (list.length === 0 || list.length > 20) {
        return sendJson(res, 400, { error: 'provide 1..20 actions' });
      }
      const prevConsole = s.console.length;
      const prevPageErr = s.pageErrors.length;
      const prevNetErr = s.networkErrors.length;
      for (const act of list) await runSingleAction(s, act);
      const settleMs = Math.max(0, Math.min(3000, Number(body.waitAfterMs ?? 150)));
      if (settleMs > 0) await s.page.waitForTimeout(settleMs);
      s.lastTitle = await s.page.title().catch(() => s.lastTitle);
      const frame = await captureFrame(s, { grid: body.grid, gridStep: body.gridStep, format: body.format });
      return sendJson(res, 200, {
        session: summarizeSession(s),
        screenshot: { mimeType: frame.mimeType, base64: frame.data.toString('base64') },
        newErrors: {
          consoleErrors: s.console.slice(prevConsole).filter((c) => c.type === 'error'),
          pageErrors: s.pageErrors.slice(prevPageErr),
          networkErrors: s.networkErrors.slice(prevNetErr),
        },
      });
    }
    return sendJson(res, 405, { error: 'method not allowed' });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`computer-use-runner listening on :${PORT} (maxSessions=${MAX_SESSIONS})`);
});

async function shutdown() {
  for (const id of [...sessions.keys()]) await closeSession(id);
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    await b?.close().catch(() => {});
  }
  server.close(() => process.exit(0));
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
