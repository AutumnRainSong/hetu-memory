# 创建和配置项目

如果是你第一次把河图装在自己的电脑上，**你就是负责这次配置的人**。下面的命令用当前 Windows 登录账号运行即可。首次配置只需要能在自己的电脑上读写项目目录。

项目目录放在要运行河图的电脑上。看板和 AI 客户端也在这台电脑上运行，并使用同一目录中的数据库和附件。配置文件里有河图用于验证访问权限的签名。

## 1. 确定项目放在哪里

在已经运行过 `npm.cmd ci` 的河图源码目录打开 PowerShell。下表四个值可以原样用于第一次试用，也可以在动手前换成自己的值。

| 示例值 | 什么时候换 |
| --- | --- |
| `D:\hetu-data\inspection-notes` | 这是数据目录。没有 D 盘就选能长期保存文件的位置，例如 `C:\Users\你的用户名\hetu-data\inspection-notes`。 |
| `team-iqc` | 这是河图里的工作空间标识。个人可以用 `my-workspace`。它会随项目记录保存。 |
| `inspection-notes` | 这是项目标识。可以用 `my-project`。以后打开同一个项目时继续用这个值。 |
| `agent-review` | 这是 AI 助手在河图里的名字。接入第二个助手时可用 `agent-coding`。三个标识都用小写字母开头，可含数字和短横线。 |

选择尚不存在的数据目录，把下面四行中的对应值换好。给同一个项目续期时，直接从第二步开始。

```powershell
$env:HETU_SETUP_DIR = 'D:\hetu-data\inspection-notes'
$env:HETU_SETUP_OWNER = 'team-iqc'
$env:HETU_SETUP_PROJECT = 'inspection-notes'
$env:HETU_SETUP_AGENT = 'agent-review'

if (Test-Path -LiteralPath $env:HETU_SETUP_DIR) {
  throw 'Choose a new directory for the initial setup.'
}
New-Item -ItemType Directory -Path $env:HETU_SETUP_DIR -Force
$env:HETU_DB = Join-Path $env:HETU_SETUP_DIR 'memory.sqlite'
npm.cmd run migrate
```

出现 `applied migrations` 且目录中有 `memory.sqlite`，就可以继续。

## 2. 给看板和助手开通访问

在同一个 PowerShell 窗口运行折叠区中的整段命令。它会把看板和助手登记到同一项目，然后生成两份 JSON 配置。

- `dashboard.env.json` 用于启动看板。示例允许查看和创建待办。如果只想查看，把命令中看板的 `['read', 'create']` 改为 `['read']`。
- `agent-review.mcp.json` 用于连接 AI 客户端。文件名跟第一步的助手标识走。示例允许记录和查找记忆。如果只想查找，把 `['memory:write']` 改为 `[]`。

<details>
<summary>复制生成配置的 PowerShell 命令</summary>

```powershell
@'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const dir = process.env.HETU_SETUP_DIR;
const owner = process.env.HETU_SETUP_OWNER;
const project = process.env.HETU_SETUP_PROJECT;
const agent = process.env.HETU_SETUP_AGENT;
if (![owner, project, agent].every(value => /^[a-z][a-z0-9-]*$/.test(value ?? ''))
    || agent === 'dashboard-operator') {
  throw Error('Choose lowercase IDs. dashboard-operator is reserved for the dashboard.');
}
const dbPath = path.join(dir, 'memory.sqlite');
const privatePath = path.join(dir, 'project-signing-key.pem');
const publicPath = path.join(dir, 'public.pem');

if (!fs.existsSync(privatePath)) {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { flag: 'wx', mode: 0o600 });
}
const key = crypto.createPrivateKey(fs.readFileSync(privatePath));
const publicPem = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
if (!fs.existsSync(publicPath)) fs.writeFileSync(publicPath, publicPem, { flag: 'wx' });
if (fs.readFileSync(publicPath, 'utf8') !== publicPem) throw Error('Public key mismatch');

const db = new DatabaseSync(dbPath);
const identities = ['dashboard-operator', agent];
try {
  db.exec('BEGIN');
  for (const id of identities) {
    db.prepare('INSERT INTO agent_state (agent_id, owner_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, owner);
    const row = db.prepare('SELECT owner_id, disabled FROM agent_state WHERE agent_id = ?').get(id);
    if (row.owner_id !== owner || row.disabled) throw Error('Identity unavailable: ' + id);
    db.prepare('INSERT INTO agent_membership (agent_id, project_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, project);
  }
  db.exec('COMMIT');
} finally { db.close(); }

fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
const shared = {
  HETU_DB: dbPath,
  HETU_BLOBS: path.join(dir, 'blobs'),
  HETU_PROJECT: project,
  HETU_OWNER: owner,
  HETU_PUBLIC_KEY: publicPath
};
function grant(aud, id, capabilities, extra = {}) {
  const payload = Buffer.from(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 86400, jti: crypto.randomUUID(),
    authContext: { ownerId: owner, agentId: id, projectIds: [project],
      capabilities, maxSensitivity: 'normal', canReadGlobal: false },
    ...extra
  })).toString('base64url');
  return payload + '.' + crypto.sign(null, Buffer.from(payload), key).toString('base64url');
}
const dashboard = { ...shared, HETU_GRANT: grant('hetu-dashboard',
  'dashboard-operator', [], { tasks: ['read', 'create'] }) };
const mcp = { mcpServers: { hetu: {
  command: process.execPath,
  args: ['--experimental-transform-types', path.resolve('src/host/stdio.ts')],
  env: { ...shared, HETU_GRANT: grant('hetu-stdio', agent, ['memory:write']) }
} } };
for (const [name, data] of [['dashboard.env.json', dashboard], [agent + '.mcp.json', mcp]]) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600 });
}
'@ | node --input-type=commonjs
```

</details>

两份配置有效期为一天。续期时把第一步的四个变量设回原值，跳过建库，重新执行本节，再重启看板并更新客户端配置。接入第二个助手时只换 `HETU_SETUP_AGENT`。例如改成 `agent-coding`，会生成 `agent-coding.mcp.json`。脚本也会重新生成看板配置。重新签发的配置有自己的到期时间，已发出的配置继续有效直至各自到期或被撤销。

`project-signing-key.pem` 用来签发配置，留在这台电脑上。包含签名授权的两份 JSON 也应保存在受限目录中。Windows 上用文件夹属性的 **安全** 页检查可读取该目录的账号。

## 3. 启动看板

在河图源码目录运行。新开的 PowerShell 窗口里先把第一行设成实际数据目录。

```powershell
$env:HETU_SETUP_DIR = 'D:\hetu-data\inspection-notes'
$configPath = Join-Path $env:HETU_SETUP_DIR 'dashboard.env.json'
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
foreach ($entry in $config.PSObject.Properties) {
  [Environment]::SetEnvironmentVariable($entry.Name, [string]$entry.Value, 'Process')
}
npm.cmd run dashboard
```

浏览器打开终端打印的完整本机网址，包括 `#` 后的部分。关掉窗口后可以按同样的步骤重新打开，项目数据仍保存在第一步所选目录里。

## 4. 连接 AI 客户端

客户端需要能启动本地 MCP 工具，设置里通常写作 **MCP stdio**。在这台电脑打开生成的 `agent-review.mcp.json`，按客户端的设置方式选其一。

| 客户端的设置方式 | 怎么填 |
| --- | --- |
| JSON 中有 `mcpServers` | 把生成文件中 `mcpServers` 下的 `hetu` 条目并入现有对象，保留原有工具。 |
| 提供添加工具的表单 | 名称填 `hetu`，连接类型选 **stdio**，把 `command`、`args` 和 `env` 分别填到命令、参数、环境变量。 |

生成文件里的 `command` 是这台电脑的 Node.js 路径。`args` 中的第二项是当前河图源码目录下的 `src/host/stdio.ts` 完整路径。移动源码后更新这个路径。

保存后重连工具。让助手调用河图的 `introspect`，应看到你填写的工作空间、项目和助手标识。接下来写一条工作记录，在看板里搜它的关键词。[日常使用](../LOCAL-GUIDE.md)

<details>
<summary>换电脑时移交项目</summary>

移交面向一份单项目库，适合旧电脑交给新电脑接着用。两台电脑各有本地数据库，日常写入不会自动同步。下面的路径是示例。发送端先关闭看板、Agent 和后台写入程序，并备份数据库与附件。

1. **准备包内容和传输密钥**。准备已检查的项目源码 ZIP，例如 `D:\handoff\source.zip`。如果要导出当前河图源码，可在 Git 工作目录执行 `node scripts/export-source.mjs D:\handoff\source.zip`。用 `npm.cmd run portable -- keygen D:\handoff\transfer.key` 生成传输密钥。包与密钥分开交给接收方。
2. **从旧电脑交付**。沿用原项目的 `HETU_DB`、`HETU_BLOBS`、`HETU_OWNER`、`HETU_PROJECT`。将 `HETU_TRANSFER_KEY` 指向密钥文件，`HETU_DEVICE` 填旧电脑标识，例如 `laptop-a`，`HETU_SOURCE_ZIP` 指向 ZIP，`HETU_SOURCE_HASH` 填 `sha256:` 加该 ZIP 的小写 SHA-256。PowerShell 可用 `'sha256:' + (Get-FileHash -LiteralPath $env:HETU_SOURCE_ZIP -Algorithm SHA256).Hash.ToLowerInvariant()` 得出。准备好停止旧库写入时，设置 `$env:HETU_HANDOFF = 'HANDOFF_READ_ONLY'` 并执行 `npm.cmd run portable -- handoff D:\handoff\project.pm`。这会将旧库设为只读。若提示 `HANDOFF_COMMITTED_USE_RECOVER`，保留原路径和临时文件，用 `npm.cmd run portable -- recover D:\handoff\project.pm` 完成输出。
3. **在新电脑接收**。设置 `$env:HETU_OWNER = 'team-iqc'` 和 `$env:HETU_PROJECT = 'inspection-notes'`，两处换成旧项目的原值，`HETU_TRANSFER_KEY` 指向新电脑收到的密钥，`HETU_PACKAGE` 指向收到的 `project.pm`。用可信渠道取得发送回执，将其中的 `digest` 和 `origin` 填到 `HETU_PACKAGE_HASH` 和 `HETU_ORIGIN`。首次发送如无 `parent`，运行 `$env:HETU_PARENT = 'initial'`。之后按上次确认接收的包 ID 核对。执行 `npm.cmd run portable -- receive D:\hetu-data\inspection-copy`，目标目录须尚未存在。在新目录用第二步重新生成本机连接配置，保留原有工作空间和项目标识。

共享项目包不含助手私有笔记和旧连接授权。旧包可能仍含后来删除的资料。换设备前应核对已知副本并处置旧包，河图无法自动删除别处的文件。如果项目曾删除过记录，导入前将 `HETU_FLOOR_PACKAGE` 指向已确认的最新完整包，例如 `D:\handoff\latest.pm`，并将 `HETU_FLOOR_HASH` 设为那份包回执中的 `digest`。河图会拒绝缺少该包已知删除记录的导入。仍有其他设备的删除记录没汇总时，先不要导入。

如果两台电脑都曾离线修改，先保留完整基包和两端交付包。支持的合并范围、增量包限制和删除记录规则见[项目移交设计](architecture/multi-agent/PORTABLE-PROJECT-MEMORY-CONTRACT.md)和[删除传播设计](architecture/multi-agent/DATA-DELETION-PROPAGATION-CONTRACT.md)。合并命令接受 `HETU_BASE_PACKAGE`、`HETU_LEFT_PACKAGE`、`HETU_RIGHT_PACKAGE` 以及各自匹配的 `_HASH`。发生任务历史冲突时保留原包并人工处理。

</details>
