#!/usr/bin/env node
/**
 * arena-bridge/agent.mjs — 发起端（沙箱/任意机器）脚本（协议 v1）
 *
 * 用法：
 *   node agent.mjs call <tool> '<argsJSON>' [--timeout 秒]
 *   node agent.mjs status          # 查看 inbox/outbox 里有哪些信封
 *   node agent.mjs clean           # 清空 inbox/outbox 里遗留的文件（测试用）
 *
 * 环境变量：
 *   ARENA_BRIDGE_TOKEN      64位hex 会话 token（或 --token-file 指定文件）
 *   GH_TOKEN / GITHUB_TOKEN GitHub API token（沙箱里可不设，走代理注入）
 *
 * 退出码：0=成功；1=对方返回 ok:false；2=等待超时（对端 poller 没在跑？）
 * stdout 输出：对端返回的完整 JSON（{ok, result|error, dur_ms}）
 */
import fs from 'fs';
import path from 'path';
import https from 'https';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const PROTO = 1;
const REPO = process.env.ARENA_BRIDGE_REPO || 'leedl366/pattern-workbench';
const BRANCH = process.env.ARENA_BRIDGE_BRANCH || 'arena/3cd75fee-pattern-workbench';
const INBOX = 'arena-bridge/inbox';
const OUTBOX = 'arena-bridge/outbox';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const warn = (...a) => console.error('[agent]', ...a);
function err(code, msg) { const e = new Error(msg); e.code = code; return e; }

// ---------- HKDF + AES-256-GCM ----------
function hkdf(ikm, salt, info, len) {
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  let t = Buffer.alloc(0), okm = Buffer.alloc(0), i = 1;
  while (okm.length < len) {
    t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i++])])).digest();
    okm = Buffer.concat([okm, t]);
  }
  return okm.slice(0, len);
}
let KEY = null;
function aadOf(env) { return Buffer.from(`arena-bridge|${PROTO}|${env.id}|${env.kind}`, 'utf8'); }
function seal(id, kind, obj) {
  const env = { v: PROTO, id, kind, ts: Date.now(), alg: 'A256GCM' };
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  c.setAAD(aadOf(env));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  env.n = iv.toString('base64');
  env.t = c.getAuthTag().toString('base64');
  env.ct = ct.toString('base64');
  return env;
}
function open(env) {
  if (!env || env.v !== PROTO) throw err('E_DECRYPT', `协议版本不匹配: v=${env && env.v}`);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(env.n, 'base64'));
    d.setAAD(aadOf(env));
    d.setAuthTag(Buffer.from(env.t, 'base64'));
    const pt = Buffer.concat([d.update(Buffer.from(env.ct, 'base64')), d.final()]);
    return JSON.parse(pt.toString('utf8'));
  } catch (e) {
    if (e.code && e.code.startsWith('E_')) throw e;
    throw err('E_DECRYPT', `解密失败: ${e.message}`);
  }
}
const newId = () => new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');

// ---------- GitHub REST ----------
const GH_TOKEN = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const headers = { 'User-Agent': 'arena-bridge-agent/1.0.0', 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (GH_TOKEN) headers['Authorization'] = 'Bearer ' + GH_TOKEN;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const req = https.request({ hostname: 'api.github.com', path: p, method, headers, timeout: 30000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时（30s）')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const apiPath = (rel) => `/repos/${REPO}/contents/${rel.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(BRANCH)}`;
async function listDir(dir) {
  const r = await api('GET', apiPath(dir));
  if (r.status === 404) return { status: 404, items: [] };
  if (r.status !== 200) return { status: r.status, items: [], error: r.json && r.json.message };
  return { status: 200, items: Array.isArray(r.json) ? r.json : [r.json] };
}
async function getFile(rel) {
  const r = await api('GET', apiPath(rel));
  if (r.status !== 200) return { status: r.status };
  const obj = r.json;
  if (obj.content && obj.encoding === 'base64') return { status: 200, buf: Buffer.from(String(obj.content).replace(/\s+/g, ''), 'base64') };
  if (obj.size > 0 && obj.sha) {
    const b = await api('GET', `/repos/${REPO}/git/blobs/${obj.sha}`);
    if (b.status === 200 && b.json && b.json.content) return { status: 200, buf: Buffer.from(String(b.json.content).replace(/\s+/g, ''), 'base64') };
    return { status: b.status, error: b.json && b.json.message };
  }
  return { status: 200, buf: Buffer.alloc(0) };
}
async function putFile(rel, buf, message) {
  const p = `/repos/${REPO}/contents/${rel.split('/').map(encodeURIComponent).join('/')}`;
  const payload = { message, content: buf.toString('base64'), branch: BRANCH };
  for (let i = 0; i < 5; i++) {
    const r = await api('PUT', p, payload);
    if (r.status === 201 || r.status === 200) return r;
    if (r.status === 409) { await sleep(500 + i * 500); continue; }
    if (r.status === 422) {
      const cur = await api('GET', apiPath(rel));
      if (cur.status === 200 && cur.json && cur.json.sha) { payload.sha = cur.json.sha; continue; }
      if (cur.status === 404) { await sleep(400); continue; }
    }
    return r;
  }
  return { status: 409, json: { message: 'putFile 重试耗尽' } };
}
async function delFile(rel) {
  const p = `/repos/${REPO}/contents/${rel.split('/').map(encodeURIComponent).join('/')}`;
  for (let i = 0; i < 4; i++) {
    const cur = await api('GET', apiPath(rel));
    if (cur.status === 404) return { status: 404 };
    if (cur.status !== 200 || !cur.json || !cur.json.sha) { await sleep(400); continue; }
    const r = await api('DELETE', p, { message: `bridge del ${path.basename(rel)}`, sha: cur.json.sha, branch: BRANCH });
    if (r.status === 200 || r.status === 404) return r;
    if (r.status === 409) { await sleep(500); continue; }
    return r;
  }
  return { status: 409, json: { message: 'delFile 重试耗尽' } };
}

// ---------- CLI ----------
function loadToken(argv) {
  const ti = argv.indexOf('--token-file');
  const tf = ti >= 0 ? argv[ti + 1] : null;
  const candidates = [
    tf && path.resolve(tf),
    path.join(path.dirname(fileURLToPath(import.meta.url)), '.token'),
    path.join(process.env.HOME || '', '.arena-bridge', 'token'),
    process.env.ARENA_BRIDGE_TOKEN_FILE,
  ].filter(Boolean);
  for (const c of candidates) { if (c && fs.existsSync(c)) return fs.readFileSync(c, 'utf8').trim(); }
  if (process.env.ARENA_BRIDGE_TOKEN) return process.env.ARENA_BRIDGE_TOKEN.trim();
  console.error('[FATAL] 找不到 bridge token（--token-file / ARENA_BRIDGE_TOKEN / ~/.arena-bridge/token）');
  process.exit(1);
}

async function cmdCall(argv) {
  const tool = argv[0];
  if (!tool) { console.error('用法: agent.mjs call <tool> \'<argsJSON>\' [--timeout 秒]'); process.exit(1); }
  let args = {};
  let rest = argv.slice(1);
  if (rest.length && !rest[0].startsWith('--')) { try { args = JSON.parse(rest[0]); } catch (e) { console.error(`[FATAL] argsJSON 解析失败: ${e.message}`); process.exit(1); } rest = rest.slice(1); }
  let timeout = 90;
  const ti = rest.indexOf('--timeout');
  if (ti >= 0 && rest[ti + 1]) timeout = Number(rest[ti + 1]) || 90;

  const id = newId();
  const env = seal(id, 'req', { tool, args });
  const put = await putFile(`${INBOX}/${id}.req.json`, Buffer.from(JSON.stringify(env), 'utf8'), `bridge req ${id} ${tool}`);
  if (put.status !== 201 && put.status !== 200) {
    console.error(`[FATAL] 写入 inbox 失败 HTTP ${put.status}: ${put.json ? put.json.message : put.text}`);
    process.exit(1);
  }
  warn(`请求已发出 ${id} → ${tool}（等待对端 poller，超时 ${timeout}s）`);

  const deadline = Date.now() + timeout * 1000;
  let warned = false;
  while (Date.now() < deadline) {
    await sleep(1500);
    const got = await getFile(`${OUTBOX}/${id}.res.json`);
    if (got.status === 404) {
      if (!warned && Date.now() + 30000 > deadline + timeout * 1000 - 30000) { /* noop */ }
      continue;
    }
    if (got.status !== 200) { warn(`查响应 HTTP ${got.status}，重试…`); continue; }
    let res;
    try { res = open(JSON.parse(got.buf.toString('utf8'))); }
    catch (e) { console.error(`[FATAL] 响应解不开: ${e.message}`); process.exit(1); }
    await delFile(`${OUTBOX}/${id}.res.json`);
    await delFile(`${INBOX}/${id}.req.json`); // 对端应已删，兜底
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }
  await delFile(`${INBOX}/${id}.req.json`);
  console.error(`[TIMEOUT] 等了 ${timeout}s 没等到响应 —— 对端 poller.mjs 是否在运行？（可用 agent.mjs status 查看）`);
  process.exit(2);
}

async function cmdStatus() {
  const ib = await listDir(INBOX);
  const ob = await listDir(OUTBOX);
  const fmt = (l, name) => {
    console.log(`${name}: HTTP ${l.status}${l.error ? ' ' + l.error : ''}`);
    for (const f of l.items) console.log(`  - ${f.name} (${f.size}B)`);
    if (l.status === 200 && !l.items.length) console.log('  (空)');
  };
  fmt(ib, 'inbox (我发出的请求)');
  fmt(ob, 'outbox (对端的响应)');
  if (ob.status === 200 && ob.items.length) {
    console.log('提示: 对端 poller 可能还没启动，或响应刚写入还没被我取走。');
  }
  if (ib.status === 200 && ib.items.length) {
    console.log('提示: inbox 里有待处理请求——poller 没在跑。去电脑上启动 poller.mjs。');
  }
}

async function cmdClean() {
  let n = 0;
  for (const dir of [INBOX, OUTBOX]) {
    const l = await listDir(dir);
    for (const f of l.items) {
      if (!f.name.endsWith('.json')) continue;
      const r = await delFile(`${dir}/${f.name}`);
      if (r.status === 200 || r.status === 404) n++;
      else warn(`删除失败 ${dir}/${f.name}: HTTP ${r.status}`);
    }
  }
  console.log(`清理完成：删除 ${n} 个文件`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  KEY = hkdf(Buffer.from(loadToken(argv), 'utf8'), Buffer.from('arena-bridge-v1', 'utf8'), Buffer.from('aes-256-gcm', 'utf8'), 32);
  if (cmd === 'call') return cmdCall(argv.slice(1));
  if (cmd === 'status') return cmdStatus();
  if (cmd === 'clean') return cmdClean();
  console.error('用法: agent.mjs <call|status|clean> …（见文件头注释）');
  process.exit(1);
}
main().catch((e) => { console.error('[FATAL]', e); process.exit(1); });
