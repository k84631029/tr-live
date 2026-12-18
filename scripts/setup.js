'use strict';
/**
 * One-time setup: downloads MediaMTX (and FFmpeg on Windows) into ./bin
 * and creates .env with random passwords. Safe to run again.
 *   npm run setup
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT, BIN_DIR, IS_WIN, ensureDir, findBinary, randomPassword } = require('../server/util');

const say = (m) => console.log('• ' + m);
const ok = (m) => console.log('✓ ' + m);
const warn = (m) => console.log('! ' + m);

function platformTag() {
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
  const osName = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
  if (!arch || !osName) throw new Error(`نظام غير مدعوم: ${process.platform}/${process.arch}`);
  return { osName, arch, ext: osName === 'windows' ? 'zip' : 'tar.gz' };
}

async function download(url, dest) {
  const res = await fetch(url, { headers: { 'User-Agent': 'tr-live-setup' } });
  if (!res.ok) throw new Error(`تحميل فشل ${res.status}: ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  let got = 0;
  let lastPct = -1;
  for await (const chunk of res.body) {
    out.write(chunk);
    got += chunk.length;
    if (total) {
      const pct = Math.floor((got / total) * 100);
      if (pct % 10 === 0 && pct !== lastPct) {
        process.stdout.write(`  ${pct}%\r`);
        lastPct = pct;
      }
    }
  }
  await new Promise((r) => out.end(r));
  process.stdout.write('       \r');
}

function extract(archive, dir) {
  ensureDir(dir);
  // Windows 10+ ships bsdtar, which also opens .zip files.
  execFileSync('tar', ['-xf', archive, '-C', dir], { stdio: 'inherit' });
}

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const r = findFile(p, name);
      if (r) return r;
    } else if (entry.name.toLowerCase() === name.toLowerCase()) return p;
  }
  return null;
}

async function setupMediaMTX() {
  const exe = IS_WIN ? 'mediamtx.exe' : 'mediamtx';
  const target = path.join(BIN_DIR, exe);
  if (fs.existsSync(target) && !process.argv.includes('--update')) {
    ok('MediaMTX موجود (للتحديث: npm run setup -- --update)');
    return;
  }
  const { osName, arch, ext } = platformTag();
  say('جلب آخر إصدار من MediaMTX…');
  const suffix = `_${osName}_${arch}.${ext}`;
  let asset = null;
  let tag = '';
  try {
    const res = await fetch('https://api.github.com/repos/bluenviron/mediamtx/releases/latest', {
      headers: { 'User-Agent': 'tr-live-setup', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const rel = await res.json();
    tag = rel.tag_name;
    asset = (rel.assets || []).find((a) => a.name.endsWith(suffix));
  } catch {
    // API rate-limited or blocked: follow the "latest" redirect to learn the tag.
    const res = await fetch('https://github.com/bluenviron/mediamtx/releases/latest', { headers: { 'User-Agent': 'tr-live-setup' } });
    tag = (res.url.match(/\/tag\/(v[\d.]+)/) || [])[1];
    if (!tag) throw new Error('تعذّر معرفة آخر إصدار من MediaMTX');
    const name = `mediamtx_${tag}${suffix}`;
    asset = { name, browser_download_url: `https://github.com/bluenviron/mediamtx/releases/download/${tag}/${name}` };
  }
  if (!asset) throw new Error(`لا يوجد ملف ${suffix} في ${tag}`);
  const rel = { tag_name: tag };
  say(`تحميل ${asset.name}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trlive-'));
  const archive = path.join(tmp, asset.name);
  await download(asset.browser_download_url, archive);
  extract(archive, tmp);
  const bin = findFile(tmp, exe);
  if (!bin) throw new Error('لم يتم العثور على mediamtx داخل الملف');
  ensureDir(BIN_DIR);
  fs.copyFileSync(bin, target);
  if (!IS_WIN) fs.chmodSync(target, 0o755);
  fs.rmSync(tmp, { recursive: true, force: true });
  ok(`MediaMTX ${rel.tag_name} جاهز`);
}

async function setupFFmpeg() {
  const found = findBinary('ffmpeg');
  if (found && !process.argv.includes('--update')) {
    ok(`FFmpeg موجود (${found})`);
    return;
  }
  if (IS_WIN) {
    const url = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip';
    say('تحميل FFmpeg لويندوز (قرابة 200MB، انتظر قليلاً)…');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trlive-'));
    const archive = path.join(tmp, 'ffmpeg.zip');
    await download(url, archive);
    extract(archive, tmp);
    const bin = findFile(tmp, 'ffmpeg.exe');
    if (!bin) throw new Error('لم يتم العثور على ffmpeg.exe داخل الملف');
    ensureDir(BIN_DIR);
    fs.copyFileSync(bin, path.join(BIN_DIR, 'ffmpeg.exe'));
    fs.rmSync(tmp, { recursive: true, force: true });
    ok('FFmpeg جاهز');
    return;
  }
  if (process.platform === 'darwin') {
    warn('FFmpeg غير مثبت. ثبّته بالأمر:  brew install ffmpeg');
    warn('(لو ما عندك Homebrew: https://brew.sh)');
  } else {
    warn('FFmpeg غير مثبت. ثبّته بالأمر:  sudo apt install -y ffmpeg');
  }
}

function setupEnv() {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) {
    ok('ملف .env موجود');
    return;
  }
  let text = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  const password = randomPassword(10);
  text = text
    .replace(/^ADMIN_PASSWORD=.*$/m, `ADMIN_PASSWORD=${password}`)
    .replace(/^PUBLISH_KEY=.*$/m, `PUBLISH_KEY=${randomPassword(12)}`);
  fs.writeFileSync(envFile, text);
  ok('أُنشئ ملف .env');
  console.log(`\n  كلمة مرور لوحة التحكم:  ${password}\n  (موجودة أيضاً في ملف .env)\n`);
}

(async () => {
  console.log('\nTR LIVE — التجهيز\n');
  try {
    setupEnv();
    await setupMediaMTX();
    await setupFFmpeg();
    console.log('\nانتهى. شغّل الآن:  npm start\n');
  } catch (err) {
    console.error('\n✗ ' + err.message + '\n');
    process.exit(1);
  }
})();
