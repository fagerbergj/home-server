import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3011);
const API_TOKEN = (process.env.COMPUTER_USE_API_TOKEN || '').trim();
const ADB_TARGET = (process.env.ADB_TARGET || 'android-emulator:5555').trim();
const ADB_TARGETS_RAW = (process.env.ADB_TARGETS || '').trim();
const APK_DIR = resolve(process.env.APK_DIR || '/apks');
const IDLE_TIMEOUT_MS = Math.max(60_000, Number(process.env.IDLE_TIMEOUT_MS || 15 * 60_000));
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_APK_BYTES = 200 * 1024 * 1024;
const MAX_RING = 200;
const ADB_TIMEOUT_MS = 25_000;
const ADB_INSTALL_TIMEOUT_MS = 120_000;
const UI_DUMP_REMOTE = '/data/local/tmp/quack_ui.xml';

const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const ACTIVITY_RE = /^[a-zA-Z0-9_.$]+$/;
const RAW_KEYCODE_RE = /^KEYCODE_[A-Z0-9_]+$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const SAFE_DEVICE_NAME_RE = /^[a-zA-Z0-9._-]{1,32}$/;

/** Parses `ADB_TARGETS` (`target=host:5556,min=host2:5556`) or falls back to single `ADB_TARGET`. */
export function parseAdbTargets(rawTargets, fallbackTarget = 'android-emulator:5555') {
  const out = [];
  const seen = new Set();
  const source = String(rawTargets || '').trim();
  if (source) {
    for (const part of source.split(/[\n,]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      const name = (eq > 0 ? trimmed.slice(0, eq) : `device-${out.length + 1}`).trim().toLowerCase();
      const target = (eq > 0 ? trimmed.slice(eq + 1) : trimmed).trim();
      if (!SAFE_DEVICE_NAME_RE.test(name) || !target || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, target });
    }
  }
  if (out.length === 0) {
    out.push({ name: 'default', target: String(fallbackTarget || 'android-emulator:5555').trim() });
  }
  return out;
}

const DEVICES = parseAdbTargets(ADB_TARGETS_RAW, ADB_TARGET);
const DEVICE_MAP = new Map(DEVICES.map((d) => [d.name, d]));
const MAX_SESSIONS = Math.max(1, Math.min(DEVICES.length, Number(process.env.MAX_SESSIONS || DEVICES.length)));

const KEY_MAP = {
  enter: 'KEYCODE_ENTER',
  return: 'KEYCODE_ENTER',
  backspace: 'KEYCODE_DEL',
  delete: 'KEYCODE_FORWARD_DEL',
  tab: 'KEYCODE_TAB',
  space: 'KEYCODE_SPACE',
  ' ': 'KEYCODE_SPACE',
  escape: 'KEYCODE_BACK',
  esc: 'KEYCODE_BACK',
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  recents: 'KEYCODE_APP_SWITCH',
  appswitch: 'KEYCODE_APP_SWITCH',
  overview: 'KEYCODE_APP_SWITCH',
  menu: 'KEYCODE_MENU',
  power: 'KEYCODE_POWER',
  volumeup: 'KEYCODE_VOLUME_UP',
  volumedown: 'KEYCODE_VOLUME_DOWN',
  arrowup: 'KEYCODE_DPAD_UP',
  arrowdown: 'KEYCODE_DPAD_DOWN',
  arrowleft: 'KEYCODE_DPAD_LEFT',
  arrowright: 'KEYCODE_DPAD_RIGHT',
  up: 'KEYCODE_DPAD_UP',
  down: 'KEYCODE_DPAD_DOWN',
  left: 'KEYCODE_DPAD_LEFT',
  right: 'KEYCODE_DPAD_RIGHT',
  pageup: 'KEYCODE_PAGE_UP',
  pagedown: 'KEYCODE_PAGE_DOWN',
};

let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default ?? m).catch(() => null);
  }
  return sharpPromise;
}

/** Escapes text for Android `input text` (runs through device sh). */
export function escapeAdbText(text) {
  let out = '';
  for (const ch of text) {
    if (ch === ' ') out += '%s';
    else if (/[\\'"`$&|;()<>*?[\]{}~!#]/.test(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

/**
 * Splits a single-line string into escaped `input text` chunks so literal `%s`
 * or `% ` sequences are never merged into Android's `%s` -> space decoder.
 */
export function splitAdbTextChunks(text) {
  if (!text) return [];
  return text.split(/(?<=%)(?=[s ])/).filter(Boolean).map(escapeAdbText);
}

/** Maps a friendly key name or raw KEYCODE_* constant to an Android keyevent code. */
export function mapKeyToAndroidKeycode(rawKey) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) throw Object.assign(new Error('press requires a non-empty key'), { status: 400 });
  if (RAW_KEYCODE_RE.test(trimmed)) return trimmed;
  const normalized = trimmed.toLowerCase().replace(/[\s_-]+/g, '');
  if (KEY_MAP[normalized]) return KEY_MAP[normalized];
  if (/^key([a-z])$/.test(normalized)) return `KEYCODE_${normalized.slice(3).toUpperCase()}`;
  if (/^digit([0-9])$/.test(normalized)) return `KEYCODE_${normalized.slice(5)}`;
  if (/^[a-z0-9]$/.test(normalized)) return `KEYCODE_${normalized.toUpperCase()}`;
  throw Object.assign(new Error(`unsupported Android key "${trimmed}"`), { status: 400 });
}

/** Parses `android://<pkg>[/<activity>]`, bare package, or `http(s)://...` target. */
export function parseAndroidTarget(input) {
  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';
  const rawPkg = typeof input?.package === 'string' ? input.package.trim() : '';
  const rawAct = typeof input?.activity === 'string' ? input.activity.trim() : '';

  if (rawPkg) {
    if (!PACKAGE_RE.test(rawPkg)) throw Object.assign(new Error(`invalid Android package "${rawPkg}"`), { status: 400 });
    if (rawAct && !ACTIVITY_RE.test(rawAct)) throw Object.assign(new Error(`invalid Android activity "${rawAct}"`), { status: 400 });
    return {
      kind: 'app',
      package: rawPkg,
      ...(rawAct && { activity: rawAct }),
      url: rawAct ? `android://${rawPkg}/${rawAct}` : `android://${rawPkg}`,
    };
  }
  if (!rawUrl) throw Object.assign(new Error('url or package is required'), { status: 400 });
  if (/^https?:\/\//i.test(rawUrl)) {
    return { kind: 'web', url: rawUrl };
  }
  if (rawUrl.toLowerCase().startsWith('android://')) {
    const rest = rawUrl.slice('android://'.length).replace(/\/+$/, '');
    const slash = rest.indexOf('/');
    const pkg = slash >= 0 ? rest.slice(0, slash) : rest;
    const act = slash >= 0 ? rest.slice(slash + 1) : '';
    if (!PACKAGE_RE.test(pkg)) throw Object.assign(new Error(`invalid Android package "${pkg}"`), { status: 400 });
    if (act && !ACTIVITY_RE.test(act)) throw Object.assign(new Error(`invalid Android activity "${act}"`), { status: 400 });
    return {
      kind: 'app',
      package: pkg,
      ...(act && { activity: act }),
      url: act ? `android://${pkg}/${act}` : `android://${pkg}`,
    };
  }
  throw Object.assign(new Error('target must be android://<package>[/<activity>] or http(s)://...'), { status: 400 });
}

/** Confines a local APK path strictly inside `apkDir` without path traversal. */
export async function resolveSafeApkPath(rawPath, apkDir = APK_DIR) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) throw Object.assign(new Error('apkPath is invalid'), { status: 400 });
  const root = await realpath(apkDir).catch(() => resolve(apkDir));
  const candidate = trimmed.startsWith(root + sep) ? resolve(trimmed) : resolve(root, trimmed.replace(/^\/+/, ''));
  if (!candidate.startsWith(root + sep)) {
    throw Object.assign(new Error(`apkPath must reside inside ${apkDir}`), { status: 400 });
  }
  const actual = await realpath(candidate).catch(() => {
    throw Object.assign(new Error(`APK not found: ${trimmed}`), { status: 404 });
  });
  if (!actual.startsWith(root + sep) || !actual.toLowerCase().endsWith('.apk')) {
    throw Object.assign(new Error('apkPath must point to an .apk file inside APK_DIR'), { status: 400 });
  }
  const info = await stat(actual);
  if (!info.isFile() || info.size === 0 || info.size > MAX_APK_BYTES) {
    throw Object.assign(new Error('APK file is empty or exceeds size limit'), { status: 400 });
  }
  return actual;
}

function decodeXmlEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }
  return attrs;
}

/** Parses Android `uiautomator dump` XML into compact DomHintElement[] bounding boxes. */
export function parseUiAutomatorXml(xml, limit = 80) {
  const out = [];
  const nodeRe = /<node\b([^>]+?)\/?>/g;
  let m;
  while ((m = nodeRe.exec(xml)) !== null) {
    if (out.length >= limit) break;
    const a = parseXmlAttrs(m[1]);
    const bm = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(a.bounds || '');
    if (!bm) continue;
    const x1 = Number(bm[1]);
    const y1 = Number(bm[2]);
    const x2 = Number(bm[3]);
    const y2 = Number(bm[4]);
    const width = x2 - x1;
    const height = y2 - y1;
    if (width < 2 || height < 2) continue;

    const text = (a.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const ariaLabel = (a['content-desc'] || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const resId = (a['resource-id'] || '').trim();
    const clickable = a.clickable === 'true';
    const checkable = a.checkable === 'true';
    const focusable = a.focusable === 'true';
    const scrollable = a.scrollable === 'true';
    const editable = (a.class || '').includes('EditText');
    const interactive = clickable || checkable || editable || scrollable;
    if (!interactive && !text && !ariaLabel && !resId) continue;

    const shortClass = (a.class || 'View').split('.').at(-1) || 'View';
    const role = checkable
      ? (a.checked === 'true' ? 'switch:checked' : 'switch:unchecked')
      : editable ? 'textbox'
        : clickable ? 'button'
          : focusable ? 'focusable' : undefined;

    out.push({
      tag: shortClass,
      ...(role && { role }),
      ...(text && { text }),
      ...(ariaLabel && { ariaLabel }),
      ...(resId && { id: resId.includes(':id/') ? resId.split(':id/')[1] : resId }),
      ...(a.enabled === 'false' && { disabled: true }),
      x: x1,
      y: y1,
      width,
      height,
      centerX: Math.round(x1 + width / 2),
      centerY: Math.round(y1 + height / 2),
    });
  }
  return out;
}

/** Parses `adb logcat -d -v time *:E` output into console error entries and fatal crash entries. */
export function parseLogcatLines(rawText, packageFilter) {
  const consoleErrors = [];
  const pageErrors = [];
  const lines = String(rawText || '').split(/\r?\n/);
  let crashLines = [];

  const flushCrash = () => {
    if (!crashLines.length) return;
    pageErrors.push({
      at: new Date().toISOString(),
      message: crashLines[0].slice(0, 500),
      stack: crashLines.slice(1).join('\n').slice(0, 1200),
    });
    crashLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--------- beginning of')) continue;
    if (trimmed.includes('FATAL EXCEPTION') || (crashLines.length > 0 && trimmed.includes('AndroidRuntime'))) {
      crashLines.push(trimmed);
      continue;
    }
    flushCrash();
    if (packageFilter && !trimmed.includes(packageFilter) && !trimmed.includes('AndroidRuntime')) continue;
    const isError = /\b[EF]\//.test(trimmed);
    if (isError) {
      consoleErrors.push({ at: new Date().toISOString(), type: 'error', text: trimmed.slice(0, 500) });
    }
  }
  flushCrash();
  return { consoleErrors, pageErrors };
}

/** Builds an SVG coordinate grid + optional pointer crosshair overlay for sharp compositing. */
export function buildGridOverlaySvg(width, height, step = 100, pointer = null) {
  const safeStep = Math.max(50, Math.min(400, Number(step || 100)));
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`];
  for (let x = safeStep; x < width; x += safeStep) {
    parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="rgba(0,220,255,0.4)" stroke-width="1"/>`);
    parts.push(`<rect x="${x + 2}" y="2" width="40" height="18" fill="rgba(0,0,0,0.72)"/>`);
    parts.push(`<text x="${x + 5}" y="15" fill="#7ef9ff" font-family="monospace" font-size="13" font-weight="bold">${x}</text>`);
  }
  for (let y = safeStep; y < height; y += safeStep) {
    parts.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="rgba(0,220,255,0.4)" stroke-width="1"/>`);
    parts.push(`<rect x="2" y="${y + 2}" width="40" height="18" fill="rgba(0,0,0,0.72)"/>`);
    parts.push(`<text x="5" y="${y + 15}" fill="#7ef9ff" font-family="monospace" font-size="13" font-weight="bold">${y}</text>`);
  }
  if (pointer && Number.isFinite(pointer.x) && Number.isFinite(pointer.y)) {
    const px = Math.round(pointer.x);
    const py = Math.round(pointer.y);
    parts.push(`<circle cx="${px}" cy="${py}" r="12" fill="none" stroke="rgba(255,80,80,0.95)" stroke-width="3"/>`);
    parts.push(`<line x1="${px - 18}" y1="${py}" x2="${px + 18}" y2="${py}" stroke="rgba(255,80,80,0.95)" stroke-width="3"/>`);
    parts.push(`<line x1="${px}" y1="${py - 18}" x2="${px}" y2="${py + 18}" stroke="rgba(255,80,80,0.95)" stroke-width="3"/>`);
  }
  parts.push('</svg>');
  return Buffer.from(parts.join(''), 'utf8');
}

// --- ADB Runtime ---

async function adbRaw(args, opts = {}) {
  const { stdout } = await execFileAsync('adb', args, {
    timeout: opts.timeout ?? ADB_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer ?? 24 * 1024 * 1024,
    encoding: opts.binary ? 'buffer' : 'utf8',
  });
  return stdout;
}

async function adb(target, args, opts = {}) {
  return adbRaw(['-s', target, ...args], opts);
}

const animationsDisabledFor = new Set();

function resolveDevice(rawName) {
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim().toLowerCase() : DEVICES[0].name;
  const dev = DEVICE_MAP.get(name);
  if (!dev) {
    const names = DEVICES.map((d) => d.name).join(', ');
    throw Object.assign(new Error(`unknown Android device "${name}" (available: ${names})`), { status: 400 });
  }
  return dev;
}

async function ensureConnected(target) {
  const out = await adbRaw(['connect', target], { timeout: 10_000 });
  if (out.includes('cannot connect') || out.includes('unable to connect')) {
    throw Object.assign(new Error(`ADB failed to connect to ${target}: ${out.trim()}`), { status: 502 });
  }
  const state = (await adb(target, ['get-state'], { timeout: 5_000 })).trim();
  if (state !== 'device') {
    throw Object.assign(new Error(`ADB device ${target} is in state "${state}"`), { status: 503 });
  }
  const boot = (await adb(target, ['shell', 'getprop', 'sys.boot_completed'], { timeout: 5_000 })).trim();
  if (boot !== '1') {
    throw Object.assign(new Error(`Android emulator at ${target} is still booting`), { status: 503 });
  }
  if (!animationsDisabledFor.has(target)) {
    await Promise.all([
      adb(target, ['shell', 'settings', 'put', 'global', 'window_animation_scale', '0']).catch(() => {}),
      adb(target, ['shell', 'settings', 'put', 'global', 'transition_animation_scale', '0']).catch(() => {}),
      adb(target, ['shell', 'settings', 'put', 'global', 'animator_duration_scale', '0']).catch(() => {}),
      adb(target, ['shell', 'wm', 'dismiss-keyguard']).catch(() => {}),
    ]);
    animationsDisabledFor.add(target);
  }
}

async function getDisplaySize(target) {
  const out = await adb(target, ['shell', 'wm', 'size'], { timeout: 5_000 });
  const override = /Override size:\s*(\d+)x(\d+)/.exec(out);
  const physical = /Physical size:\s*(\d+)x(\d+)/.exec(out);
  const m = override ?? physical;
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1080, height: 2400 };
}

async function getApiLevel(target) {
  const raw = (await adb(target, ['shell', 'getprop', 'ro.build.version.sdk'], { timeout: 5_000 }).catch(() => '')).trim();
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

async function getForegroundInfo(target) {
  const out = await adb(target, ['shell', 'dumpsys', 'window', 'displays']).catch(() => '');
  const m = /mCurrentFocus=Window\{[^\s]+\s+\w+\s+([^/\s}]+)\/([^\s}]+)\}/.exec(out);
  if (m) return { package: m[1], activity: m[2] };
  return { package: '', activity: '' };
}

async function installApkFromUrl(target, apkUrl) {
  if (!/^https?:\/\//i.test(apkUrl)) {
    throw Object.assign(new Error('apkUrl must use http:// or https://'), { status: 400 });
  }
  const res = await fetch(apkUrl, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw Object.assign(new Error(`failed to download APK (HTTP ${res.status})`), { status: 502 });
  const declaredLength = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_APK_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw Object.assign(new Error('downloaded APK exceeds 200 MB limit'), { status: 400 });
  }
  const chunks = [];
  let totalBytes = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_APK_BYTES) {
        await res.body.cancel().catch(() => {});
        throw Object.assign(new Error('downloaded APK exceeds 200 MB limit'), { status: 400 });
      }
      chunks.push(Buffer.from(chunk));
    }
  }
  if (totalBytes === 0) {
    throw Object.assign(new Error('downloaded APK is empty'), { status: 400 });
  }
  const buf = Buffer.concat(chunks, totalBytes);
  const dir = await mkdtemp(join(tmpdir(), 'quack-apk-'));
  const file = join(dir, 'app.apk');
  try {
    await writeFile(file, buf);
    await adb(target, ['install', '-r', '-g', file], { timeout: ADB_INSTALL_TIMEOUT_MS });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function installApk(target, opts) {
  if (opts.apkUrl) {
    await installApkFromUrl(target, String(opts.apkUrl).trim());
    return true;
  }
  if (opts.apkPath) {
    const safePath = await resolveSafeApkPath(opts.apkPath);
    await adb(target, ['install', '-r', '-g', safePath], { timeout: ADB_INSTALL_TIMEOUT_MS });
    return true;
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessions = new Map();
const openingDevices = new Set();

function pushRing(arr, item, limit = MAX_RING) {
  arr.push(item);
  if (arr.length > limit) arr.splice(0, arr.length - limit);
}

function clampCoord(val, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) throw Object.assign(new Error('coordinate must be a finite number'), { status: 400 });
  return Math.round(Math.max(0, Math.min(max, n)));
}

function summarizeSession(s) {
  return {
    id: s.id,
    driver: 'android',
    device: s.deviceName,
    ...(s.apiLevel !== undefined && { apiLevel: s.apiLevel }),
    url: s.url,
    title: s.lastTitle || s.package || 'Android',
    width: s.viewport.width,
    height: s.viewport.height,
    viewport: { width: s.viewport.width, height: s.viewport.height },
    preset: 'mobile',
    colorScheme: s.colorScheme,
    hasTouch: true,
    createdAt: new Date(s.createdAt).toISOString(),
    lastActiveAt: new Date(s.lastActiveAt).toISOString(),
    actionCount: s.actionCount,
    errorCount: s.pageErrors.length + s.console.filter((c) => c.type === 'error').length,
    lastAction: s.actions.at(-1) ?? null,
    lastPointer: s.lastPointer,
  };
}

async function captureFrame(s, opts = {}) {
  const grid = Boolean(opts.grid);
  const gridStep = Math.max(50, Math.min(400, Number(opts.gridStep || 100)));
  const format = opts.format === 'png' ? 'png' : 'jpeg';
  const quality = Math.max(40, Math.min(95, Number(opts.quality || 82)));

  const pngBuf = await adb(s.adbTarget, ['exec-out', 'screencap', '-p'], { binary: true, timeout: 15_000 });
  const sharp = await loadSharp();
  if (!sharp) {
    s.lastFrame = { data: pngBuf, mimeType: 'image/png', capturedAt: Date.now() };
    return s.lastFrame;
  }

  let img = sharp(pngBuf);
  const meta = await img.metadata().catch(() => null);
  if (meta?.width && meta?.height) {
    s.viewport = { width: meta.width, height: meta.height };
  }
  if (grid && s.viewport.width > 0 && s.viewport.height > 0) {
    const svg = buildGridOverlaySvg(s.viewport.width, s.viewport.height, gridStep, s.lastPointer);
    img = img.composite([{ input: svg, top: 0, left: 0 }]);
  }
  const data = format === 'png' ? await img.png().toBuffer() : await img.jpeg({ quality }).toBuffer();
  s.lastFrame = { data, mimeType: format === 'png' ? 'image/png' : 'image/jpeg', capturedAt: Date.now() };
  return s.lastFrame;
}

async function getDomHints(target) {
  await adb(target, ['shell', 'uiautomator', 'dump', UI_DUMP_REMOTE], { timeout: 15_000 });
  const xml = await adb(target, ['shell', 'cat', UI_DUMP_REMOTE], { timeout: 10_000 });
  return parseUiAutomatorXml(xml);
}

async function collectLogcatDelta(s) {
  let raw;
  try {
    raw = await adb(s.adbTarget, ['logcat', '-d', '-v', 'time', '*:E'], { timeout: 10_000 });
  } catch {
    return { consoleErrors: [], pageErrors: [], networkErrors: [] };
  }
  await adb(s.adbTarget, ['logcat', '-c'], { timeout: 5_000 }).catch(() => {});
  const parsed = parseLogcatLines(raw, s.package);
  for (const c of parsed.consoleErrors) pushRing(s.console, c);
  for (const p of parsed.pageErrors) pushRing(s.pageErrors, p, 50);
  return { consoleErrors: parsed.consoleErrors, pageErrors: parsed.pageErrors, networkErrors: [] };
}

async function launchTarget(adbTarget, target) {
  if (target.kind === 'web') {
    await adb(adbTarget, ['shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', target.url]);
    return;
  }
  if (target.activity) {
    const component = target.activity.startsWith('.')
      ? `${target.package}/${target.activity}`
      : target.activity.includes('/') ? target.activity : `${target.package}/${target.activity}`;
    await adb(adbTarget, ['shell', 'am', 'start', '-W', '-n', component]);
  } else {
    await adb(adbTarget, ['shell', 'monkey', '-p', target.package, '-c', 'android.intent.category.LAUNCHER', '1']);
  }
}

async function runSingleAction(s, act) {
  const { width, height } = s.viewport;
  const t = s.adbTarget;
  const type = String(act.type || '');
  switch (type) {
    case 'click': {
      const x = clampCoord(act.x, width);
      const y = clampCoord(act.y, height);
      s.lastPointer = { x, y };
      await adb(t, ['shell', 'input', 'tap', String(x), String(y)]);
      break;
    }
    case 'double_click': {
      const x = clampCoord(act.x, width);
      const y = clampCoord(act.y, height);
      s.lastPointer = { x, y };
      await adb(t, ['shell', 'input', 'tap', String(x), String(y)]);
      await sleep(80);
      await adb(t, ['shell', 'input', 'tap', String(x), String(y)]);
      break;
    }
    case 'right_click': {
      const x = clampCoord(act.x, width);
      const y = clampCoord(act.y, height);
      s.lastPointer = { x, y };
      await adb(t, ['shell', 'input', 'swipe', String(x), String(y), String(x), String(y), '600']);
      break;
    }
    case 'hold': {
      const x = clampCoord(act.x, width);
      const y = clampCoord(act.y, height);
      const durationMs = Math.max(50, Math.min(10_000, Math.round(Number(act.durationMs || 600))));
      s.lastPointer = { x, y };
      await adb(t, ['shell', 'input', 'swipe', String(x), String(y), String(x), String(y), String(durationMs)]);
      break;
    }
    case 'drag': {
      const fx = clampCoord(act.fromX, width);
      const fy = clampCoord(act.fromY, height);
      const tx = clampCoord(act.toX, width);
      const ty = clampCoord(act.toY, height);
      const durationMs = Math.max(50, Math.min(5_000, Math.round(Number(act.durationMs || 300))));
      await adb(t, ['shell', 'input', 'swipe', String(fx), String(fy), String(tx), String(ty), String(durationMs)]);
      s.lastPointer = { x: tx, y: ty };
      break;
    }
    case 'scroll': {
      const cx = act.x !== undefined ? clampCoord(act.x, width) : Math.round(width / 2);
      const cy = act.y !== undefined ? clampCoord(act.y, height) : Math.round(height / 2);
      const dx = Math.max(-width, Math.min(width, Math.round(Number(act.deltaX || 0))));
      const dy = Math.max(-height, Math.min(height, Math.round(Number(act.deltaY || 0))));
      const fx = clampCoord(cx + Math.round(dx / 2), width);
      const fy = clampCoord(cy + Math.round(dy / 2), height);
      const tx = clampCoord(cx - Math.round(dx / 2), width);
      const ty = clampCoord(cy - Math.round(dy / 2), height);
      await adb(t, ['shell', 'input', 'swipe', String(fx), String(fy), String(tx), String(ty), '280']);
      s.lastPointer = { x: tx, y: ty };
      break;
    }
    case 'move':
    case 'pointer_down':
    case 'pointer_up': {
      if (act.x !== undefined && act.y !== undefined) {
        s.lastPointer = { x: clampCoord(act.x, width), y: clampCoord(act.y, height) };
      }
      break;
    }
    case 'type': {
      const raw = String(act.text ?? '');
      const parts = raw.split('\n');
      for (let i = 0; i < parts.length; i++) {
        for (const chunk of splitAdbTextChunks(parts[i])) {
          await adb(t, ['shell', 'input', 'text', chunk]);
        }
        if (i < parts.length - 1) await adb(t, ['shell', 'input', 'keyevent', 'KEYCODE_ENTER']);
      }
      break;
    }
    case 'press': {
      const code = mapKeyToAndroidKeycode(act.key);
      await adb(t, ['shell', 'input', 'keyevent', code]);
      break;
    }
    case 'key_hold': {
      const code = mapKeyToAndroidKeycode(act.key);
      await adb(t, ['shell', 'input', 'keyevent', '--longpress', code]);
      break;
    }
    case 'wait': {
      const ms = Math.max(0, Math.min(15_000, Math.round(Number(act.ms || 500))));
      await sleep(ms);
      break;
    }
    case 'navigate': {
      const target = parseAndroidTarget({ url: act.url });
      await launchTarget(t, target);
      s.url = target.url;
      if (target.package) s.package = target.package;
      await sleep(600);
      break;
    }
    case 'reload': {
      if (s.package) {
        await adb(t, ['shell', 'am', 'force-stop', s.package]).catch(() => {});
        await launchTarget(t, { kind: 'app', package: s.package, activity: s.activity, url: s.url });
        await sleep(800);
      }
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
  if (s.package) {
    await adb(s.adbTarget, ['shell', 'am', 'force-stop', s.package]).catch(() => {});
  }
  return true;
}

async function openSession(body) {
  const dev = resolveDevice(body.device);
  const target = parseAndroidTarget(body);
  const id = typeof body.id === 'string' && SAFE_ID_RE.test(body.id) ? body.id : `android-${dev.name}-${randomUUID().slice(0, 6)}`;
  const replacingSameId = sessions.has(id);

  if (openingDevices.has(dev.name)) {
    throw Object.assign(new Error(`Android device "${dev.name}" is already opening another session`), { status: 409 });
  }
  for (const existing of sessions.values()) {
    if (existing.deviceName === dev.name && existing.id !== id) {
      throw Object.assign(new Error(`Android device "${dev.name}" is already in use by session "${existing.id}"; close it first or use another device`), { status: 409 });
    }
  }
  const projectedSessions = sessions.size + openingDevices.size - (replacingSameId ? 1 : 0);
  if (projectedSessions >= MAX_SESSIONS) {
    throw Object.assign(new Error(`maximum concurrent Android sessions (${MAX_SESSIONS}) reached; close one first`), { status: 429 });
  }

  // Reserve the device synchronously before any await so concurrent opens cannot race.
  openingDevices.add(dev.name);
  try {
    await ensureConnected(dev.target);
    if (sessions.has(id)) await closeSession(id);

    await installApk(dev.target, body);
    if (body.clearData === true && target.package) {
      await adb(dev.target, ['shell', 'pm', 'clear', target.package]).catch(() => {});
    }
    const colorScheme = body.colorScheme === 'light' ? 'light' : 'dark';
    if (body.colorScheme === 'light' || body.colorScheme === 'dark') {
      await adb(dev.target, ['shell', 'cmd', 'uimode', 'night', colorScheme === 'dark' ? 'yes' : 'no']).catch(() => {});
    }

    await adb(dev.target, ['logcat', '-c']).catch(() => {});
    await launchTarget(dev.target, target);
    const settleMs = Math.max(200, Math.min(10_000, Number(body.waitMs ?? 1500)));
    await sleep(settleMs);

    const [viewport, apiLevel, fg] = await Promise.all([
      getDisplaySize(dev.target),
      getApiLevel(dev.target),
      getForegroundInfo(dev.target),
    ]);
    const s = {
      id,
      deviceName: dev.name,
      adbTarget: dev.target,
      apiLevel,
      url: target.url,
      package: target.package || fg.package || '',
      activity: target.activity || '',
      viewport,
      colorScheme,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      lastTitle: target.package || fg.package || `Android (${dev.name})`,
      actionCount: 0,
      lastPointer: null,
      lastFrame: null,
      console: [],
      pageErrors: [],
      networkErrors: [],
      actions: [],
    };
    sessions.set(id, s);

    try {
      const [frame, domHints, recentErrors] = await Promise.all([
        captureFrame(s, { grid: body.grid, gridStep: body.gridStep, format: body.format }),
        getDomHints(dev.target).catch(() => []),
        collectLogcatDelta(s),
      ]);

      return {
        session: summarizeSession(s),
        screenshot: { mimeType: frame.mimeType, base64: frame.data.toString('base64') },
        domHints,
        recentErrors,
      };
    } catch (err) {
      await closeSession(id).catch(() => {});
      throw err;
    }
  } finally {
    openingDevices.delete(dev.name);
  }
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

async function probeDevice(dev) {
  try {
    await ensureConnected(dev.target);
    const [size, apiLevel, model] = await Promise.all([
      getDisplaySize(dev.target),
      getApiLevel(dev.target),
      adb(dev.target, ['shell', 'getprop', 'ro.product.model'], { timeout: 5_000 }).then((v) => v.trim()).catch(() => ''),
    ]);
    return { name: dev.name, target: dev.target, connected: true, booted: true, ...(apiLevel !== undefined && { apiLevel }), width: size.width, height: size.height, model };
  } catch (err) {
    return { name: dev.name, target: dev.target, connected: false, booted: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function getHealth() {
  const devices = await Promise.all(DEVICES.map(probeDevice));
  const ok = devices.some((d) => d.connected && d.booted);
  return {
    ok,
    driver: 'android',
    activeSessions: sessions.size,
    maxSessions: MAX_SESSIONS,
    devices,
  };
}

function startServer() {
  if (!API_TOKEN) {
    console.error('COMPUTER_USE_API_TOKEN is required');
    process.exit(1);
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
        return sendJson(res, 200, await getHealth());
      }
      if (!isAuthorized(req)) return sendJson(res, 401, { error: 'unauthorized' });

      if (method === 'POST' && url.pathname === '/apps/install') {
        const body = await readJson(req);
        const targets = body.device && body.device !== 'all' ? [resolveDevice(body.device)] : DEVICES;
        const installedOn = [];
        for (const dev of targets) {
          await ensureConnected(dev.target);
          const ok = await installApk(dev.target, body);
          if (!ok) return sendJson(res, 400, { error: 'provide apkUrl or apkPath' });
          installedOn.push(dev.name);
        }
        return sendJson(res, 200, { ok: true, devices: installedOn });
      }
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
        await collectLogcatDelta(s).catch(() => {});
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
        return sendJson(res, 200, { session: summarizeSession(s), elements: await getDomHints(s.adbTarget) });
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
        for (const act of list) await runSingleAction(s, act);
        const settleMs = Math.max(0, Math.min(5_000, Number(body.waitAfterMs ?? 300)));
        if (settleMs > 0) await sleep(settleMs);
        const [frame, newErrors] = await Promise.all([
          captureFrame(s, { grid: body.grid, gridStep: body.gridStep, format: body.format }),
          collectLogcatDelta(s),
        ]);
        return sendJson(res, 200, {
          session: summarizeSession(s),
          screenshot: { mimeType: frame.mimeType, base64: frame.data.toString('base64') },
          newErrors,
        });
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    const desc = DEVICES.map((d) => `${d.name}=${d.target}`).join(', ');
    console.log(`computer-use-android listening on :${PORT} (devices=[${desc}], maxSessions=${MAX_SESSIONS})`);
  });

  const shutdown = async () => {
    for (const id of [...sessions.keys()]) await closeSession(id);
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}
