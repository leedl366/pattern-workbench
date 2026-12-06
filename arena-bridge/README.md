# arena-bridge — 电脑端文件通道（协议 v1）

沙箱 ↔ 你电脑的指令通道：**GitHub 仓库当消息队列**，请求/响应都是加密信封文件。
沙箱把 `*.req.json` 写进 `arena-bridge/inbox/`，你电脑上的 `poller.mjs` 轮询取走、执行、把 `*.res.json` 写进 `arena-bridge/outbox/`，沙箱取回后两边自动删除文件。

```
沙箱 (agent.mjs)                     GitHub                        你的电脑 (poller.mjs)
  写入 inbox/<id>.req.json  ──────▶  GET inbox  ◀── 每 3 秒轮询
                                      加密内容        执行 ping/read_file/list_dir/
                                      AES-256-GCM     search_text/file_edit/file_publish/
  读取 outbox/<id>.res.json ◀──────  PUT outbox  ──▶  exec_command
  删除 res + req 文件                （自动清理）      （路径白名单 + deny_patterns 护栏）
```

## 为什么放在这个仓库？

沙箱只能访问 `github.com` 且当前凭据**不能建新仓库**（403 createRepository）、
`arena-relay` 私有仓库也不可访问（403）。所以通道搭在本会话分支
`arena/3cd75fee-pattern-workbench` 的 `arena-bridge/` 目录下。
**本仓库是公开的，所以所有信封一律加密**；以后想迁到别的仓库/分支，改 `config.json`
里的 `repo` / `branch` 两个字段即可（两端一致就行）。

## 一、部署（你的电脑，只需一次）

1. **拿脚本**（二选一）：
   - `git clone --depth 1 -b arena/3cd75fee-pattern-workbench https://github.com/leedl366/pattern-workbench.git`，然后进 `pattern-workbench/arena-bridge/`；
   - 或浏览器打开
     `https://github.com/leedl366/pattern-workbench/blob/arena/3cd75fee-pattern-workbench/arena-bridge/poller.mjs`
     右上 Download raw file，同时下载 `config.example.json`。

2. **建 GitHub Token**（poller 要用它往仓库写 outbox）：
   - 打开 github.com → 头像 → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
   - Repository access → **Only select repositories** → 勾 `leedl366/pattern-workbench`
   - Repository permissions → **Contents: Read and write** → Generate，复制 token（`github_pat_` 开头）
   - （没有 fine-grained 也行：Classic token 勾 `repo` 一个 scope 即可）
   - 如果电脑上装了已登录的 `gh` CLI，可以不建 token，把 `github_token_cmd` 填成 `gh auth token`

3. **配置**：复制 `config.example.json` → `config.json`（同目录），填一行：
   ```json
   "github_token": "github_pat_xxxxx"
   ```
   其余字段的含义：
   | 字段 | 说明 |
   |---|---|
   | `repo` / `branch` | 消息队列所在的仓库/分支（默认本仓库本分支） |
   | `bridge_token_file` | 64 位 hex 会话 token 的文件路径，默认 `C:\arena-local-bridge-data\auth-token.txt`（两端必须一致，否则解密失败） |
   | `interval_ms` | 轮询间隔，默认 3000ms，最低 1000ms |
   | `writable_roots` | **只在这里能新建/修改文件、执行命令**（file_edit / exec_command 的白名单） |
   | `readonly_roots` | 能读、能搜、能列，**不能改、不能在里面执行命令** |
   | `deny_patterns` | 命中即拒（子串匹配、不分大小写）：`.ssh`、私钥、token 等凭据文件一律不碰 |

4. **启动**：
   ```
   node poller.mjs
   ```
   看到 `自检: 仓库/分支可达 ✓ 等待请求…` 就绪。保活可参考你现有的
   supervisor.ps1 循环：`Start-Process node -ArgumentList 'C:\...\poller.mjs'`。

5. **告诉沙箱「跑起来了」** → 沙箱执行 `node agent.mjs call ping '{}'` 验证，
   通过即开始正常干活（读任务目录、写文件、跑命令）。

## 二、信封格式（两端一致）

文件内容是 UTF-8 JSON：

```json
{
  "v": 1,
  "id": "20261206041500-a1b2c3",
  "kind": "req",              // req | res
  "ts": 1796527500000,
  "alg": "A256GCM",
  "n": "<base64 12字节随机数>",
  "t": "<base64 16字节认证标签>",
  "ct": "<base64 密文>"
}
```

- **密钥**：`HKDF-SHA256(ikm=token字符串, salt="arena-bridge-v1", info="aes-256-gcm", 32B)`
- **算法**：AES-256-GCM；**AAD** = `arena-bridge|1|<id>|<kind>`（元数据一起认证，防调包）
- **明文 JSON**：req = `{"tool": "...", "args": {...}}`；
  res = `{"ok": true, "result": {...}}` 或 `{"ok": false, "error": {"code": "E_...", "msg": "..."}}`，带 `dur_ms`
- 文件名：`<id>.req.json` / `<id>.res.json`（id 按时间排序，天然唯一）
- 消息大小上限 ≈ 3MB（实测 contents PUT 3MB 通过；>1MB 的响应读取自动走 git blobs API）

## 三、工具一览（poller 执行）

| 工具 | 参数 | 说明 |
|---|---|---|
| `ping` | 无 | 回主机名/node 版本，连通性验证 |
| `read_file` | `path`, `max_bytes?`(默认256K) | 二进制自动 base64；超限 `truncated:true` |
| `list_dir` | `path`, `max_entries?` | 目录列表（name/type/size/mtime） |
| `search_text` | `path`, `pattern`, `regex?`(默认true), `max_hits?`(默认200) | 递归搜索，跳过 .git/node_modules/二进制/ >2MB 文件 |
| `file_edit` | `path`, `mode: add\|replace\|append`, `content?`, `find?`, `replace?`, `all?`, `overwrite?` | 只允许可写根；replace 多处匹配需 `all:true` |
| `file_publish` | `path`, `max_bytes?`(默认1M) | 拉产物：base64 + sha256 + mime |
| `exec_command` | `cwd`, `command`, `timeout_ms?`(默认30s) | cwd 必须在可写根内；输出截断 256KB/侧 |

错误码：`E_BAD_ARGS / E_NOT_FOUND / E_IS_DIR / E_OUT_OF_ROOTS / E_READONLY / E_DENIED / E_EXISTS / E_AMBIGUOUS / E_ACCESS / E_UNKNOWN_TOOL / E_DECRYPT / E_EXEC`。

## 四、安全约束（硬编码在 poller 里）

1. 任何路径必须**绝对路径**且落在 `writable_roots` 或 `readonly_roots` 之下，否则拒；
2. `file_edit` / `exec_command` 只认 `writable_roots`（只读目录写入 → `E_READONLY`，根外 → `E_OUT_OF_ROOTS`）；
3. `deny_patterns` 命中（如 `.ssh`、`auth-token`、`.pem`）一律 `E_DENIED`，读写执行全拒；
4. `..` 归一化后再比对前缀，逃逸不出根目录；
5. 仓库公开 → 无明文落盘，信封全程 AES-256-GCM；
6. **只跑一个 poller 实例**（多开会重复执行同一条请求）。

## 五、排障

| 现象 | 原因/处理 |
|---|---|
| 启动即 `分支不存在或无权访问` | `repo`/`branch` 写错，或 github_token 没权限读该仓库 |
| 启动即 `GitHub 认证失败 401/403` | token 无效/过期/没勾 Contents 写权限 |
| 沙箱 `call` 超时（退出码2） | poller 没在跑；先 `node agent.mjs status` 看 inbox 有没有积压 |
| `E_DECRYPT` 解密失败 | 两端 token 不一致（auth-token.txt 内容变了 / config 写错） |
| `E_OUT_OF_ROOTS` | 路径不在白名单——改 config 的 roots 或换路径 |
| 请求执行了但沙箱没收到 | outbox 有积压 → `agent.mjs status`；poller 日志里查该 id |
| 409 / 422 | 同分支并发写，脚本已自动重试 5 次；仍失败就稍后再试 |

## 六、沙箱端用法（agent.mjs）

```
node agent.mjs call ping '{}'
node agent.mjs call read_file '{"path":"C:\\Users\\Administrator\\Desktop\\x.txt"}'
node agent.mjs status
node agent.mjs clean
```
token 默认读 `~/.arena-bridge/token`（沙箱已放好），也可 `--token-file <路径>`。
退出码：0 成功 / 1 对端 ok:false / 2 超时。stdout 是完整结果 JSON。
