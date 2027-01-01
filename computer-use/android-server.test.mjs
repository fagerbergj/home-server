import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildGridOverlaySvg,
  escapeAdbText,
  mapKeyToAndroidKeycode,
  parseAdbTargets,
  parseAndroidTarget,
  parseLogcatLines,
  parseUiAutomatorXml,
  resolveSafeApkPath,
  splitAdbTextChunks,
} from './android-server.mjs';

test('parseAdbTargets parses named multi-device ADB_TARGETS and falls back to single ADB_TARGET', () => {
  assert.deepEqual(
    parseAdbTargets('target=android-emulator-target:5556,min=android-emulator-min:5556'),
    [
      { name: 'target', target: 'android-emulator-target:5556' },
      { name: 'min', target: 'android-emulator-min:5556' },
    ],
  );
  assert.deepEqual(parseAdbTargets('', 'emu:5555'), [{ name: 'default', target: 'emu:5555' }]);
});

test('escapeAdbText and splitAdbTextChunks encode spaces, shell metacharacters, and literal %s safely', () => {
  assert.equal(escapeAdbText('hello world'), 'hello%sworld');
  assert.equal(escapeAdbText('a;rm -rf /'), 'a\\;rm%s-rf%s/');
  assert.equal(escapeAdbText('$HOME "test"'), '\\$HOME%s\\"test\\"');
  assert.deepEqual(splitAdbTextChunks('100% sure %s'), ['100%', '%ssure%s%', 's']);
  assert.deepEqual(splitAdbTextChunks('plain text'), ['plain%stext']);
});

test('mapKeyToAndroidKeycode maps navigation, typing, and raw KEYCODE_* keys', () => {
  assert.equal(mapKeyToAndroidKeycode('Back'), 'KEYCODE_BACK');
  assert.equal(mapKeyToAndroidKeycode('Escape'), 'KEYCODE_BACK');
  assert.equal(mapKeyToAndroidKeycode('Home'), 'KEYCODE_HOME');
  assert.equal(mapKeyToAndroidKeycode('Enter'), 'KEYCODE_ENTER');
  assert.equal(mapKeyToAndroidKeycode('ArrowDown'), 'KEYCODE_DPAD_DOWN');
  assert.equal(mapKeyToAndroidKeycode('KEYCODE_MEDIA_PLAY_PAUSE'), 'KEYCODE_MEDIA_PLAY_PAUSE');
  assert.throws(() => mapKeyToAndroidKeycode('Bad;Key'), /unsupported Android key/);
});

test('parseAndroidTarget accepts android://, package/activity, and http(s) URLs while rejecting injection', () => {
  assert.deepEqual(parseAndroidTarget({ url: 'android://com.wit.jasonfagerberg.nightsout' }), {
    kind: 'app',
    package: 'com.wit.jasonfagerberg.nightsout',
    url: 'android://com.wit.jasonfagerberg.nightsout',
  });
  assert.deepEqual(parseAndroidTarget({ url: 'android://com.wit.jasonfagerberg.nightsout/.main.MainActivity' }), {
    kind: 'app',
    package: 'com.wit.jasonfagerberg.nightsout',
    activity: '.main.MainActivity',
    url: 'android://com.wit.jasonfagerberg.nightsout/.main.MainActivity',
  });
  assert.deepEqual(parseAndroidTarget({ package: 'com.example.app', activity: '.Main' }), {
    kind: 'app',
    package: 'com.example.app',
    activity: '.Main',
    url: 'android://com.example.app/.Main',
  });
  assert.deepEqual(parseAndroidTarget({ url: 'https://example.com' }), { kind: 'web', url: 'https://example.com' });
  assert.throws(() => parseAndroidTarget({ package: 'com.bad;rm' }), /invalid Android package/);
  assert.throws(() => parseAndroidTarget({ url: 'android://notapackage' }), /invalid Android package/);
  assert.throws(() => parseAndroidTarget({ url: 'file:///etc/passwd' }), /target must be/);
});

test('resolveSafeApkPath confines APK lookups to APK_DIR and blocks traversal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apk-test-'));
  try {
    const apk = join(dir, 'nightsout-debug.apk');
    await writeFile(apk, Buffer.from('PK\x03\x04dummy'));
    assert.equal(await resolveSafeApkPath('nightsout-debug.apk', dir), apk);
    await assert.rejects(() => resolveSafeApkPath('../etc/passwd', dir), /must reside inside/);
    await assert.rejects(() => resolveSafeApkPath('missing.apk', dir), /APK not found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseUiAutomatorXml extracts interactive bounds, text, content-desc, switch state, and resource ids', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" bounds="[0,0][1080,2280]" clickable="false" enabled="true" />
  <node class="android.widget.Button" text="Add Drink" content-desc="" resource-id="com.wit.jasonfagerberg.nightsout:id/add_btn" clickable="true" enabled="true" bounds="[100,200][500,320]" />
  <node class="android.widget.Switch" text="Dark Mode" checkable="true" checked="true" clickable="true" enabled="true" bounds="[40,400][1040,520]" />
  <node class="android.widget.EditText" text="" content-desc="Weight &amp; units" clickable="true" enabled="false" bounds="[40,600][600,700]" />
</hierarchy>`;
  const hints = parseUiAutomatorXml(xml);
  assert.equal(hints.length, 3);
  assert.deepEqual(hints[0], {
    tag: 'Button',
    role: 'button',
    text: 'Add Drink',
    id: 'add_btn',
    x: 100,
    y: 200,
    width: 400,
    height: 120,
    centerX: 300,
    centerY: 260,
  });
  assert.equal(hints[1].role, 'switch:checked');
  assert.equal(hints[2].ariaLabel, 'Weight & units');
  assert.equal(hints[2].disabled, true);
});

test('parseLogcatLines separates FATAL EXCEPTION crashes from error log lines', () => {
  const sample = [
    '--------- beginning of crash',
    '01-01 20:00:01.000 E/AndroidRuntime( 1234): FATAL EXCEPTION: main',
    '01-01 20:00:01.001 E/AndroidRuntime( 1234): Process: com.wit.jasonfagerberg.nightsout',
    '01-01 20:00:01.002 E/AndroidRuntime( 1234): java.lang.IllegalStateException: boom',
    '01-01 20:00:02.000 E/OtherApp( 9999): noisy unrelated error',
    '01-01 20:00:03.000 E/NightsOut( 1234): com.wit.jasonfagerberg.nightsout db failed',
  ].join('\n');
  const parsed = parseLogcatLines(sample, 'com.wit.jasonfagerberg.nightsout');
  assert.equal(parsed.pageErrors.length, 1);
  assert.match(parsed.pageErrors[0].message, /FATAL EXCEPTION/);
  assert.match(parsed.pageErrors[0].stack, /IllegalStateException/);
  assert.equal(parsed.consoleErrors.length, 1);
  assert.match(parsed.consoleErrors[0].text, /db failed/);
});

test('parseLogcatLines does not truncate past 200 error entries so logcat deltas never stall', () => {
  const lines = Array.from({ length: 251 }, (_, i) => `01-01 20:00:00.${String(i).padStart(3, '0')} E/App( 1): err-${i}`);
  const parsed = parseLogcatLines(lines.join('\n'), '');
  assert.equal(parsed.consoleErrors.length, 251);
  assert.match(parsed.consoleErrors[250].text, /err-250/);
});

test('buildGridOverlaySvg renders coordinate grid lines and pointer crosshair', () => {
  const svg = buildGridOverlaySvg(400, 800, 200, { x: 150, y: 250 }).toString('utf8');
  assert.match(svg, /width="400" height="800"/);
  assert.match(svg, /x1="200"/);
  assert.match(svg, /circle cx="150" cy="250"/);
});
