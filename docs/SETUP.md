# 创建和配置项目

在你要使用河图的电脑上操作。打开包含 `package.json` 的源码目录，安装依赖后运行：

```sh
npm install
npm run hetu
```

Windows PowerShell 如果拦截 `npm.ps1`，改用 `npm.cmd install` 和 `npm.cmd run hetu`。

## 选择启动方式

| 菜单 | 会发生什么 |
| --- | --- |
| **1. 使用默认项目** | 按回车即可。第一次在用户目录下的 `.hetu/projects/my-project` 建库，之后继续打开同一个项目。 |
| **2. 自定义新项目或打开已有项目** | 输入项目目录。如果目录已有通过菜单创建的项目，会直接打开。新建时继续填写下表的设置。 |
| **3. 打开临时演示** | 看看已有记忆和待办是什么样。演示资料在临时目录里。 |

### 自定义时怎么填

提示里的方括号展示默认值。按回车采用它。标识用小写字母开头，可含数字和短横线。

| 设置 | 默认值 | 什么时候改 |
| --- | --- | --- |
| 项目目录 | 用户目录下的 `.hetu/projects/my-project` | 想把资料放到指定磁盘时，可填 `D:\hetu-data\inspection-notes`。创建新项目时请填写一个新目录。 |
| 工作空间标识 | `personal` | 标记项目资料属于谁。团队使用时可填 `team-iqc`。 |
| 项目标识 | `my-project` | 给这项工作一个固定名称，例如 `inspection-notes`。记忆和待办会归到这个项目。 |
| 助手标识 | `my-agent` | 用来记录写入者，例如 `agent-review`。这是河图内的名字。 |
| 看板可以创建待办 | `y` | 只想查看时填 `n`。 |
| 助手可以记录记忆 | `y` | 只想让助手查找资料时填 `n`。 |

建好后浏览器打开终端打印的完整本机网址，保留 `#` 后的部分。运行期间保持窗口开启。下次启动默认项目仍然选 **1**。自定义项目选 **2** 后输入原目录，也可直接运行：

```powershell
npm.cmd run hetu -- --project "D:\hetu-data\inspection-notes"
```

把引号中的路径换成终端显示过的项目目录。已有手动生成的 `dashboard.env.json` 时，使用 `npm.cmd run hetu -- "配置文件的完整路径"`。

## 连接 AI 客户端

打开终端提示的助手配置文件，例如 `agent-review.mcp.json`。客户端需支持在本机启动 MCP 工具，连接类型通常写作 **stdio**。

| 客户端的设置方式 | 怎么填 |
| --- | --- |
| JSON 中有 `mcpServers` | 把生成文件中 `mcpServers` 下的 `hetu` 条目并入现有对象，保留原有工具。 |
| 提供添加工具的表单 | 名称填 `hetu`，连接类型选 **stdio**。把文件里的 `command`、`args` 和 `env` 分别填到命令、参数和环境变量。 |

`command` 是本机的 Node.js 路径。`args` 指定怎样启动河图工具。`env` 带上项目位置和连接授权。保存后重新连接，工具列表应出现 `remember` 和 `recall`。让助手写下一个决定，然后在看板里搜关键词。[日常使用](../LOCAL-GUIDE.md)

每次通过菜单打开项目时，河图会重新生成授权文件。授权有效期为一天。客户端提示过期时，重新打开项目并更新客户端里的授权配置。项目目录中的数据库和附件继续使用原来那份。两份 JSON 含访问授权，签名密钥用于生成授权，请保存在仅可信账号可读的本机目录。

<details>
<summary>换电脑时移交项目</summary>

移交面向一份单项目库，适合旧电脑交给新电脑接着用。两台电脑各有本地数据库，日常写入不会自动同步。下面的路径是示例。发送端先关闭看板、Agent 和后台写入程序，并备份数据库与附件。

1. **准备包内容和传输密钥**。准备已检查的项目源码 ZIP，例如 `D:\handoff\source.zip`。如果要导出当前河图源码，可在 Git 工作目录执行 `node scripts/export-source.mjs D:\handoff\source.zip`。用 `npm.cmd run portable -- keygen D:\handoff\transfer.key` 生成传输密钥。包与密钥分开交给接收方。
2. **从旧电脑交付**。从项目目录的 `dashboard.env.json` 取出 `HETU_DB`、`HETU_BLOBS`、`HETU_OWNER` 和 `HETU_PROJECT`，在发送终端用 `$env:HETU_DB = '完整数据库路径'` 的写法逐一设置。将 `HETU_TRANSFER_KEY` 指向密钥文件，`HETU_DEVICE` 填旧电脑标识，例如 `laptop-a`，`HETU_SOURCE_ZIP` 指向 ZIP，`HETU_SOURCE_HASH` 填 `sha256:` 加该 ZIP 的小写 SHA-256。PowerShell 可用 `'sha256:' + (Get-FileHash -LiteralPath $env:HETU_SOURCE_ZIP -Algorithm SHA256).Hash.ToLowerInvariant()` 得出。准备好停止旧库写入时，设置 `$env:HETU_HANDOFF = 'HANDOFF_READ_ONLY'` 并执行 `npm.cmd run portable -- handoff D:\handoff\project.pm`。这会将旧库设为只读。若提示 `HANDOFF_COMMITTED_USE_RECOVER`，保留原路径和临时文件，用 `npm.cmd run portable -- recover D:\handoff\project.pm` 完成输出。
3. **在新电脑接收**。设置 `$env:HETU_OWNER = 'team-iqc'` 和 `$env:HETU_PROJECT = 'inspection-notes'`，两处换成旧项目的原值，`HETU_TRANSFER_KEY` 指向新电脑收到的密钥，`HETU_PACKAGE` 指向收到的 `project.pm`。用可信渠道取得发送回执，将其中的 `digest` 和 `origin` 填到 `HETU_PACKAGE_HASH` 和 `HETU_ORIGIN`。首次发送如无 `parent`，运行 `$env:HETU_PARENT = 'initial'`。之后按上次确认接收的包 ID 核对。执行 `npm.cmd run portable -- receive D:\hetu-data\inspection-copy`，目标目录须尚未存在。打开下方「为移交收到的数据库生成本机配置」，用新目录和原来的工作空间、项目标识生成连接文件。

共享项目包不含助手私有笔记和旧连接授权。旧包可能仍含后来删除的资料。换设备前应核对已知副本并处置旧包，河图无法自动删除别处的文件。如果项目曾删除过记录，导入前将 `HETU_FLOOR_PACKAGE` 指向已确认的最新完整包，例如 `D:\handoff\latest.pm`，并将 `HETU_FLOOR_HASH` 设为那份包回执中的 `digest`。河图会拒绝缺少该包已知删除记录的导入。仍有其他设备的删除记录没汇总时，先不要导入。

如果两台电脑都曾离线修改，先保留完整基包和两端交付包。支持的合并范围、增量包限制和删除记录规则见[项目移交设计](architecture/multi-agent/PORTABLE-PROJECT-MEMORY-CONTRACT.md)和[删除传播设计](architecture/multi-agent/DATA-DELETION-PROPAGATION-CONTRACT.md)。合并命令接受 `HETU_BASE_PACKAGE`、`HETU_LEFT_PACKAGE`、`HETU_RIGHT_PACKAGE` 以及各自匹配的 `_HASH`。发生任务历史冲突时保留原包并人工处理。

</details>


<details>
<summary>为移交收到的数据库生成本机配置</summary>

接收工具会在新目录生成 `memory.sqlite` 和 `blobs`。在河图源码目录打开 PowerShell，把以下四个值换成新设备上的目录、原项目的两个标识以及新助手的标识。

```powershell
$env:HETU_SETUP_DIR = 'D:\hetu-data\inspection-copy'
$env:HETU_SETUP_OWNER = 'team-iqc'
$env:HETU_SETUP_PROJECT = 'inspection-notes'
$env:HETU_SETUP_AGENT = 'agent-review'
```

运行下面一整段命令，生成看板与助手的授权。两份授权有效期均为一天。示例给看板开通查看和创建待办的权限，给助手开通查找和记录权限。只读时分别改成 `['read']` 和 `[]`。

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

启动看板时传入生成的文件路径，例如 `npm.cmd run hetu -- "D:\hetu-data\inspection-copy\dashboard.env.json"`。按上面的连接步骤导入生成的助手配置。

</details>
