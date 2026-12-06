#!/usr/bin/env node
/**
 * arena-bridge/poller.mjs — 电脑端轮询脚本（协议 v1）
 *
 * 用法：
 *   node poller.mjs                    # 使用脚本同目录的 config.json
 *   node poller.mjs /path/to/config.json
 *   node poller.mjs --once             # 只跑一轮（调试用）
 *
 * 依赖：Node.js >= 14（零第三方依赖，只用内置模块）
 * 协议说明见同目录 README.md
 */
import fs from 'fs';
import path from 'path';
import https from 'https';
import crypto from 'crypto';
import os from 'os';
import { spawn, execSync } from 'child_process';
import { fileURLToPath } from 'url';

const BRIDGE_VERSION = 'arena-bridge-poller/1.0.0';
const PROTO = 1; // 协议版本
const INBOX = 'arena-bridge/inbox';
const OUTBOX = 'arena-bridge/outbox';

// ---------- 小工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toTimeString().slice(0, 8)}]`, ...a);
const warn = (...a) => console.warn(`[${new Date().toTimeString().slice(0, 8)}] WARN`, ...a);
function err(code, msg) { const e = new Error(msg); e.code = code; return e; }
function clamp(v, dflt, max) { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return dflt; return Math.min(n, max); }

// ---------- HKDF-SHA256 (RFC 5869，兼容旧 Node) ----------
function hkdf(ikm, salt, info, len) {
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  let t = Buffer.alloc(0), okm = Buffer.alloc(0), i = 1;
  while (okm.length < len) {
    t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i++])])).digest();
    okm = Buffer.concat([okm, t]);
  }
  return okm.slice(0, len);
}

// ---------- 加密信封：AES-256-GCM ----------
// key = HKDF-SHA256(token_hex字符串, salt="arena-bridge-v1", info="aes-256-gcm", 32B)
// AAD = "arena-bridge|<proto>|<id>|<kind>" （绑定元数据，防篡改/防调包）
let KEY = null;
function deriveKey(tokenStr) {
  return hkdf(Buffer.from(String(tokenStr).trim(), 'utf8'), Buffer.from('arena-bridge-v1', 'utf8'), Buffer.from('aes-256-gcm', 'utf8'), 32);
}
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
  if (!env || typeof env !== 'object') throw err('E_DECRYPT', '信封为空或不是 JSON 对象');
  if (env.v !== PROTO) throw err('E_DECRYPT', `协议版本不匹配：对端 v=${env.v}，本端 v=${PROTO}`);
  if (env.alg !== 'A256GCM') throw err('E_DECRYPT', `不支持的算法: ${env.alg}`);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(env.n, 'base64'));
    d.setAAD(aadOf(env));
    d.setAuthTag(Buffer.from(env.t, 'base64'));
    const pt = Buffer.concat([d.update(Buffer.from(env.ct, 'base64')), d.final()]);
    return JSON.parse(pt.toString('utf8'));
  } catch (e) {
    if (e.code && e.code.startsWith('E_')) throw e;
    throw err('E_DECRYPT', `解密失败：${e.message}（两边 token 是否一致？）`);
  }
}
function newId() {
  return new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
}

// ---------- GitHub REST（零依赖 https） ----------
let CFG = null;
let GH_TOKEN = '';
function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const headers = {
      'User-Agent': BRIDGE_VERSION,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (GH_TOKEN) headers['Authorization'] = 'Bearer ' + GH_TOKEN;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const req = https.request({ hostname: 'api.github.com', path: p, method, headers, timeout: 30000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时（30s）')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const apiPath = (rel) => `/repos/${CFG.repo}/contents/${rel.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(CFG.branch)}`;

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
  if (obj.content && obj.encoding === 'base64') {
    return { status: 200, buf: Buffer.from(String(obj.content).replace(/\s+/g, ''), 'base64') };
  }
  // >1MB 的文件 contents 返回空 content → 走 git blobs API
  if (obj.size > 0 && obj.sha) {
    const b = await api('GET', `/repos/${CFG.repo}/git/blobs/${obj.sha}`);
    if (b.status === 200 && b.json && b.json.content) {
      return { status: 200, buf: Buffer.from(String(b.json.content).replace(/\s+/g, ''), 'base64') };
    }
    return { status: b.status, error: b.json && b.json.message };
  }
  return { status: 200, buf: Buffer.alloc(0) };
}
async function putFile(rel, buf, message) {
  const p = `/repos/${CFG.repo}/contents/${rel.split('/').map(encodeURIComponent).join('/')}`;
  const payload = { message, content: buf.toString('base64'), branch: CFG.branch };
  for (let i = 0; i < 5; i++) {
    const r = await api('PUT', p, payload);
    if (r.status === 201 || r.status === 200) return r;
    if (r.status === 409) { await sleep(500 + i * 500); continue; }          // 分支头被并发移动 → 重试
    if (r.status === 422) {                                                  // 文件已存在 → 取 sha 覆盖
      const cur = await api('GET', apiPath(rel));
      if (cur.status === 200 && cur.json && cur.json.sha) { payload.sha = cur.json.sha; continue; }
      if (cur.status === 404) { await sleep(400); continue; }
    }
    return r;
  }
  return { status: 409, json: { message: 'putFile 重试耗尽（409/422）' } };
}
async function delFile(rel) {
  const p = `/repos/${CFG.repo}/contents/${rel.split('/').map(encodeURIComponent).join('/')}`;
  for (let i = 0; i < 4; i++) {
    const cur = await api('GET', apiPath(rel));
    if (cur.status === 404) return { status: 404 };
    if (cur.status !== 200 || !cur.json || !cur.json.sha) { await sleep(400); continue; }
    const r = await api('DELETE', p, { message: `bridge del ${path.basename(rel)}`, sha: cur.json.sha, branch: CFG.branch });
    if (r.status === 200 || r.status === 404) return r;
    if (r.status === 409) { await sleep(500); continue; }
    return r;
  }
  return { status: 409, json: { message: 'delFile 重试耗尽' } };
}

// ---------- 路径安全 ----------
function toNorm(p) {
  let s = path.resolve(String(p));
  if (process.platform === 'win32') s = s.replace(/\//g, '\\').toLowerCase();
  return s;
}
function under(root, p) {
  const r = toNorm(root), q = toNorm(p);
  if (r === q) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return q.startsWith(r.endsWith(sep) ? r : r + sep);
}
function denied(p) {
  const s = toNorm(p);
  return (CFG.deny_patterns || []).some((d) => s.includes(String(d).toLowerCase()));
}
/** needWrite=true 时只允许可写根（file_edit / exec cwd）；false 时可读可写根都行 */
function guard(p, needWrite) {
  if (typeof p !== 'string' || !p) throw err('E_BAD_ARGS', 'path 必填');
  if (!path.isAbsolute(p)) throw err('E_BAD_ARGS', `path 必须是绝对路径: ${p}`);
  const rp = path.resolve(p);
  if (denied(rp)) throw err('E_DENIED', `路径命中 deny_patterns（密钥/凭据不碰）: ${p}`);
  const inW = (CFG.writable_roots || []).some((r) => under(r, rp));
  const inR = (CFG.readonly_roots || []).some((r) => under(r, rp));
  if (needWrite) {
    if (!inW) throw err(inR ? 'E_READONLY' : 'E_OUT_OF_ROOTS', inR ? `只读目录，不能写入/执行: ${p}` : `路径不在可写目录内: ${p}`);
  } else if (!inW && !inR) {
    throw err('E_OUT_OF_ROOTS', `路径不在允许访问的目录内: ${p}`);
  }
  return rp;
}
function contentBuf(args) {
  if (typeof args.content !== 'string') throw err('E_BAD_ARGS', 'content 必填（字符串）');
  if (args.encoding === 'base64') return Buffer.from(args.content, 'base64');
  return Buffer.from(args.content, 'utf8');
}

// ---------- 工具 ----------
function tPing() {
  return { pong: true, bridge: BRIDGE_VERSION, host: os.hostname(), platform: process.platform, node: process.version, time: new Date().toISOString() };
}
function tReadFile(args) {
  const p = guard(args.path, false);
  let st; try { st = fs.statSync(p); } catch { throw err('E_NOT_FOUND', `文件不存在: ${args.path}`); }
  if (st.isDirectory()) throw err('E_IS_DIR', `是目录不是文件，请用 list_dir: ${args.path}`);
  const max = clamp(args.max_bytes, 262144, 3145728); // 默认 256KB，硬上限 3MB
  const len = Math.min(st.size, max);
  const buf = Buffer.alloc(len);
  if (len > 0) { const fd = fs.openSync(p, 'r'); try { fs.readSync(fd, buf, 0, len, 0); } finally { fs.closeSync(fd); } }
  const isBin = buf.includes(0);
  return { path: p, size: st.size, returned: len, truncated: st.size > len, encoding: isBin ? 'base64' : 'utf8', content: isBin ? buf.toString('base64') : buf.toString('utf8') };
}
function tListDir(args) {
  const p = guard(args.path, false);
  let items; try { items = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { throw err('E_ACCESS', `无法读取目录: ${e.message}`); }
  const cap = clamp(args.max_entries, 2000, 10000);
  const entries = items.slice(0, cap).map((it) => {
    let size = null, mtime = null;
    try { const s = fs.statSync(path.join(p, it.name)); size = s.size; mtime = s.mtime.toISOString(); } catch { /* ignore */ }
    return { name: it.name, type: it.isDirectory() ? 'dir' : it.isFile() ? 'file' : 'other', size, mtime };
  });
  entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
  return { path: p, entries, total: items.length, truncated: items.length > cap };
}
function tSearchText(args) {
  const root = guard(args.path, false);
  const pattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!pattern) throw err('E_BAD_ARGS', 'pattern 必填');
  const isRegex = args.regex !== false;
  let re = null;
  if (isRegex) { try { re = new RegExp(pattern); } catch (e) { throw err('E_BAD_ARGS', `正则无效: ${e.message}`); } }
  const maxHits = clamp(args.max_hits, 200, 5000);
  const hits = []; let scanned = 0, truncated = false;
  const skipDirs = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.next', 'dist', 'build', '.idea', '.vscode']);
  const walk = (dir, depth) => {
    if (truncated || depth > 12) return;
    let items; try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (truncated) return;
      const fp = path.join(dir, it.name);
      if (denied(fp)) continue;
      if (it.isDirectory()) { if (!skipDirs.has(it.name)) walk(fp, depth + 1); continue; }
      if (!it.isFile()) continue;
      let st; try { st = fs.statSync(fp); } catch { continue; }
      if (st.size > 2 * 1024 * 1024) continue; // 单文件 >2MB 跳过
      scanned++;
      let text; try { text = fs.readFileSync(fp, 'utf8'); } catch { continue; }
      if (text.includes('\0')) continue; // 二进制跳过
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = isRegex ? re.test(line) : line.includes(pattern);
        if (m) {
          hits.push({ file: fp, line: i + 1, text: line.length > 400 ? line.slice(0, 400) + '…' : line });
          if (hits.length >= maxHits) { truncated = true; return; }
        }
      }
    }
  };
  walk(root, 0);
  return { root, hits, files_scanned: scanned, truncated };
}
function tFileEdit(args) {
  const p = guard(args.path, true);
  const mode = args.mode;
  if (mode === 'add') {
    const buf = contentBuf(args);
    if (fs.existsSync(p) && !args.overwrite) throw err('E_EXISTS', `文件已存在（要覆盖加 overwrite:true）: ${args.path}`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buf);
    return { path: p, mode, bytes_written: buf.length, created: true };
  }
  if (mode === 'append') {
    const buf = contentBuf(args);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, buf);
    return { path: p, mode, bytes_written: buf.length };
  }
  if (mode === 'replace') {
    const find = typeof args.find === 'string' ? args.find : '';
    if (!find) throw err('E_BAD_ARGS', 'replace 模式需要 find（要被替换的原文）');
    const rep = typeof args.replace === 'string' ? args.replace : '';
    let text; try { text = fs.readFileSync(p, 'utf8'); } catch { throw err('E_NOT_FOUND', `文件不存在: ${args.path}`); }
    const parts = text.split(find);
    const count = parts.length - 1;
    if (count === 0) throw err('E_NOT_FOUND', '未找到 find 文本（一个都没匹配到）');
    if (count > 1 && !args.all) throw err('E_AMBIGUOUS', `找到 ${count} 处匹配；请用更精确的 find 或加 all:true`);
    const out = parts.join(rep);
    fs.writeFileSync(p, out, 'utf8');
    return { path: p, mode, bytes_written: Buffer.byteLength(out, 'utf8'), replaced: count };
  }
  throw err('E_BAD_ARGS', 'mode 必须是 add | replace | append');
}
function tFilePublish(args) {
  const p = guard(args.path, false);
  let st; try { st = fs.statSync(p); } catch { throw err('E_NOT_FOUND', `文件不存在: ${args.path}`); }
  if (st.isDirectory()) throw err('E_IS_DIR', `是目录: ${args.path}`);
  const max = clamp(args.max_bytes, 1048576, 3145728); // 默认 1MB，硬上限 3MB
  const len = Math.min(st.size, max);
  const buf = Buffer.alloc(len);
  if (len > 0) { const fd = fs.openSync(p, 'r'); try { fs.readSync(fd, buf, 0, len, 0); } finally { fs.closeSync(fd); } }
  const ext = path.extname(p).toLowerCase();
  const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.zip': 'application/zip', '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain' }[ext] || 'application/octet-stream';
  return { path: p, name: path.basename(p), size: st.size, returned: len, truncated: st.size > len, mime, sha256: crypto.createHash('sha256').update(buf).digest('hex'), encoding: 'base64', content: buf.toString('base64') };
}
function tExecCommand(args) {
  const cwd = guard(args.cwd || (CFG.writable_roots || [])[0], true);
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) throw err('E_BAD_ARGS', 'command 必填');
  const timeout = clamp(args.timeout_ms, 30000, 300000); // 默认 30s，上限 5min
  const full = process.platform === 'win32' ? `chcp 65001>nul & ${command}` : command;
  return new Promise((resolve) => {
    let child;
    try { child = spawn(full, { cwd, shell: true, windowsHide: true }); }
    catch (e) { resolve({ stdout: '', stderr: String(e.message), exit_code: -1, timed_out: false, truncated: false, duration_ms: 0, cwd }); return; }
    let stdout = '', stderr = '', so = false, se = false;
    const CAP = 262144;
    if (child.stdout) child.stdout.on('data', (d) => { if (stdout.length < CAP) stdout += d; else so = true; });
    if (child.stderr) child.stderr.on('data', (d) => { if (stderr.length < CAP) stderr += d; else se = true; });
    const t0 = Date.now();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeout);
    child.on('error', (e) => { clearTimeout(timer); resolve({ stdout, stderr: stderr + String(e.message), exit_code: -1, timed_out: false, truncated: so || se, duration_ms: Date.now() - t0, cwd }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, exit_code: code, timed_out: false, truncated: so || se, duration_ms: Date.now() - t0, cwd }); });
  });
}
async function runTool(tool, args) {
  switch (tool) {
    case 'ping': return tPing();
    case 'read_file': return tReadFile(args);
    case 'list_dir': return tListDir(args);
    case 'search_text': return tSearchText(args);
    case 'file_edit': return tFileEdit(args);
    case 'file_publish': return tFilePublish(args);
    case 'exec_command': return tExecCommand(args);
    default: throw err('E_UNKNOWN_TOOL', `未知工具: ${tool}（可用: ping/read_file/list_dir/search_text/file_edit/file_publish/exec_command）`);
  }
}

// ---------- 状态 ----------
let statePath = '', state = { processed: {} };
function saveState() {
  try { fs.writeFileSync(statePath + '.tmp', JSON.stringify(state)); fs.renameSync(statePath + '.tmp', statePath); } catch (e) { warn('状态保存失败:', e.message); }
}
function pruneState() {
  const keys = Object.keys(state.processed);
  if (keys.length > 1000) {
    keys.sort((a, b) => state.processed[a] - state.processed[b]);
    for (const k of keys.slice(0, keys.length - 800)) delete state.processed[k];
  }
}

// ---------- 主循环 ----------
async function cycle() {
  const listing = await listDir(INBOX);
  if (listing.status === 404) return; // 目录还没建，正常
  if (listing.status !== 200) { warn(`列 inbox 失败 HTTP ${listing.status}: ${listing.error || ''}`); return; }
  const reqs = listing.items.filter((f) => f.name && f.name.endsWith('.req.json'));
  for (const f of reqs) {
    const id = f.name.replace(/\.req\.json$/, '');
    if (state.processed[id]) { await delFile(`${INBOX}/${f.name}`); continue; } // 已处理过（上次删除失败）→ 补删
    const got = await getFile(`${INBOX}/${f.name}`);
    if (got.status === 404) continue;
    if (got.status !== 200) { warn(`读取请求 ${id} 失败 HTTP ${got.status}`); continue; }
    let payload;
    try { payload = open(JSON.parse(got.buf.toString('utf8'))); }
    catch (e) { warn(`请求 ${id} 解不开: ${e.message}`); continue; }
    const t0 = Date.now();
    let res;
    try { res = { ok: true, result: await runTool(payload.tool, payload.args || {}) }; }
    catch (e) { res = { ok: false, error: { code: e.code || 'E_EXEC', msg: e.message } }; }
    res.dur_ms = Date.now() - t0;
    const env = seal(id, 'res', res);
    const put = await putFile(`${OUTBOX}/${id}.res.json`, Buffer.from(JSON.stringify(env), 'utf8'), `bridge res ${id}`);
    if (put.status === 201 || put.status === 200) {
      state.processed[id] = Date.now();
      pruneState(); saveState();
      log(`${res.ok ? '✓' : '✗'} ${payload.tool} ${id} ${res.ok ? '' : res.error.code + ' '}(${res.dur_ms}ms)`);
      await delFile(`${INBOX}/${f.name}`); // 由 poller 删除已消费的请求
    } else {
      warn(`响应写入失败 ${id}: HTTP ${put.status} ${put.json ? put.json.message : ''}（下轮重试）`);
    }
  }
}

// ---------- 配置加载 ----------
function loadBridgeToken() {
  if (CFG.bridge_token) return String(CFG.bridge_token);
  if (CFG.bridge_token_file) {
    const p = path.resolve(CFG.bridge_token_file);
    if (!fs.existsSync(p)) { console.error(`[FATAL] bridge_token_file 不存在: ${p}`); process.exit(1); }
    return fs.readFileSync(p, 'utf8').trim();
  }
  const envT = process.env.ARENA_BRIDGE_TOKEN;
  if (envT) return String(envT).trim();
  console.error('[FATAL] 配置缺少 bridge_token / bridge_token_file（64位hex，即 auth-token.txt 的内容）');
  process.exit(1);
}
function loadGithubToken() {
  if (CFG.github_token) return String(CFG.github_token).trim();
  if (CFG.github_token_file) {
    const p = path.resolve(CFG.github_token_file);
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  }
  if (CFG.github_token_cmd) {
    try {
      const out = execSync(CFG.github_token_cmd, { encoding: 'utf8', timeout: 10000 });
      if (out && out.trim()) return out.trim();
    } catch (e) { warn(`github_token_cmd 执行失败: ${e.message}`); }
  }
  return (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
}

async function main() {
  const argv = process.argv.slice(2);
  const once = argv.includes('--once');
  const positional = argv.filter((a) => !a.startsWith('--'));
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const configPath = positional[0] ? path.resolve(positional[0]) : path.join(__dirname, 'config.json');
  if (!fs.existsSync(configPath)) {
    console.error(`[FATAL] 找不到配置文件: ${configPath}`);
    console.error('  复制 config.example.json → config.json，填好 github_token 后再运行。详见 README.md');
    process.exit(1);
  }
  try { CFG = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch (e) { console.error(`[FATAL] 配置不是合法 JSON: ${e.message}`); process.exit(1); }

  CFG.repo = CFG.repo || 'leedl366/pattern-workbench';
  CFG.branch = CFG.branch || 'arena/3cd75fee-pattern-workbench';
  CFG.interval_ms = clamp(CFG.interval_ms, 3000, 600000);
  if (CFG.interval_ms < 1000) CFG.interval_ms = 1000;
  CFG.writable_roots = Array.isArray(CFG.writable_roots) ? CFG.writable_roots : [];
  CFG.readonly_roots = Array.isArray(CFG.readonly_roots) ? CFG.readonly_roots : [];
  CFG.deny_patterns = Array.isArray(CFG.deny_patterns) && CFG.deny_patterns.length
    ? CFG.deny_patterns
    : ['.ssh', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'auth-token', 'bridge_key', '.git-credentials', '.netrc', '.pem'];
  if (!CFG.writable_roots.length) { console.error('[FATAL] writable_roots 为空——没有可写目录，file_edit/exec 无法工作'); process.exit(1); }

  KEY = deriveKey(loadBridgeToken());
  GH_TOKEN = loadGithubToken();
  if (!GH_TOKEN) warn('未配置 github_token——读取没问题，但写 outbox 会 401（请配置 PAT，见 README.md）');

  statePath = path.join(path.dirname(configPath), 'state.json');
  if (fs.existsSync(statePath)) {
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { state = { processed: {} }; }
  }
  state.processed = state.processed || {};

  log(`${BRIDGE_VERSION} 启动`);
  log(`  仓库: ${CFG.repo} @ ${CFG.branch}`);
  log(`  可写: ${CFG.writable_roots.join(' | ')}`);
  log(`  只读: ${CFG.readonly_roots.join(' | ')}`);
  log(`  轮询间隔: ${CFG.interval_ms}ms | GitHub token: ${GH_TOKEN ? '已配置' : '未配置(WARN)'}`);

  // 启动自检：确认仓库/分支可达
  const check = await api('GET', `/repos/${CFG.repo}/git/matching-refs/heads/${CFG.branch.split('/').map(encodeURIComponent).join('/')}`);
  if (check.status === 404) { console.error(`[FATAL] 分支不存在或无权访问: ${CFG.repo} @ ${CFG.branch}`); process.exit(1); }
  if (check.status === 401 || check.status === 403) { console.error(`[FATAL] GitHub 认证失败 HTTP ${check.status}: ${check.json ? check.json.message : ''}`); process.exit(1); }
  if (check.status !== 200) warn(`分支自检 HTTP ${check.status}（继续尝试）`);
  else log('  自检: 仓库/分支可达 ✓ 等待请求…（Ctrl+C 退出）');

  let stopping = false;
  process.on('SIGINT', () => { if (stopping) process.exit(0); stopping = true; log('收到退出信号，完成当前轮后退出…'); });
  let n = 0;
  while (!stopping) {
    try { await cycle(); } catch (e) { warn(`本轮异常: ${e.code || ''} ${e.message}`); }
    n++;
    if (n % 100 === 0) log(`心跳 #${n}（仍在运行）`);
    if (once) break;
    await sleep(CFG.interval_ms);
  }
  saveState();
  log('已停止');
}
main().catch((e) => { console.error('[FATAL]', e); process.exit(1); });
