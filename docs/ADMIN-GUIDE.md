# 配置河图项目

下面用 Windows PowerShell 配置一个具体项目。看板与 Agent 共用一套数据库、附件目录和公钥，各自使用独立授权。已有团队配置时，直接用同事给你的配置连接。

## 1. 建库

先在包含 `package.json` 的河图目录执行过 `npm.cmd ci`。下面四个值按你的情况改，后续命令会沿用它们。

| 示例 | 怎么选 |
| --- | --- |
| `D:\hetu-data\inspection-notes` | 你电脑上的新目录，用来长期保存项目文件 |
| `team-iqc` | 项目所有者的内部标识，例如团队简称 |
| `inspection-notes` | 项目标识，例如工作名称的英文简称 |
| `agent-review` | 这个 Agent 在河图里的名字，每个 Agent 单独取名 |

```powershell
$env:HETU_SETUP_DIR = 'D:\hetu-data\inspection-notes'
$env:HETU_SETUP_OWNER = 'team-iqc'
$env:HETU_SETUP_PROJECT = 'inspection-notes'
$env:HETU_SETUP_AGENT = 'agent-review'
New-Item -ItemType Directory -Path $env:HETU_SETUP_DIR
$env:HETU_DB = Join-Path $env:HETU_SETUP_DIR 'memory.sqlite'
npm.cmd run migrate
```

看到 `applied migrations` 后，目录里应出现 `memory.sqlite`。

## 2. 登记成员并生成配置

在同一个 PowerShell 窗口复制运行下面一整段。它会登记一个看板身份和上一步填写的 Agent，并在项目目录生成两份有效期为一天的配置。只需看任务时，把代码中看板的 `['read', 'create']` 改为 `['read']`。Agent 只需查记忆时，把 `['memory:write']` 改为 `[]`。

<details>
<summary>复制配置命令</summary>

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
const dbPath = path.join(dir, 'memory.sqlite');
const privatePath = path.join(dir, 'admin-private.pem');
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
for (const [name, data] of [['dashboard.env.json', dashboard], ['agent.mcp.json', mcp]]) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600 });
}
'@ | node
```

</details>

`admin-private.pem` 由管理员留在本机，限制为本人可访问。两份 JSON 都含访问授权，只交给对应使用者。需要续期时保留原项目目录及标识，重新运行本节即可。增设 Agent 时，换成新 Agent 的名字再运行，随后为各 Agent 分开保存生成的配置文件，避免覆盖。重新签发不会提前撤销旧授权。

## 3. 打开看板和连接 Agent

**看板**。在源码目录执行以下命令。浏览器打开终端打印的完整地址，保留 `#` 后面的内容。

```powershell
$config = Get-Content -Raw (Join-Path $env:HETU_SETUP_DIR 'dashboard.env.json') | ConvertFrom-Json
$config.PSObject.Properties | ForEach-Object {
  [Environment]::SetEnvironmentVariable($_.Name, [string]$_.Value, 'Process')
}
npm.cmd run dashboard
```

下次开新窗口时，重新设置第一节的 `HETU_SETUP_DIR`，再执行上面的启动命令。

**Agent**。打开项目目录里的 `agent.mcp.json`。如果客户端用 `mcpServers` 配置，把其中名为 `hetu` 的条目合并到客户端配置里。如果客户端有表单，服务器类型选 **stdio**，命令填 `command`，参数逐项填 `args`，环境变量按 `env` 原样填入。生成的路径适用于执行配置的本机。源码移动后，更新参数中的 `src/host/stdio.ts` 完整路径。

重连后调用河图的 `introspect` 应看到 `agent-review` 和 `inspection-notes`，或者你第一节实际填入的名字。接着让 Agent 记录一句工作决定，在看板里搜其中一个词。

## 离线管理员移交

用于管理员移交独占的单项目库。先停止所有写入进程和后台任务，清理未完成操作，备份数据库和附件。使用受控目录和支持硬链接的本地文件系统。整个包在内存中处理。受信任管理员负责核对最新回执与来源、保管密钥和控制旧副本。包可能包含聊天原文、归档和已隐藏的内容。

1. 在 Git 仓库运行 node scripts/export-source.mjs source.zip 可从当前提交导出河图源码，不含未提交文件、项目记忆或 Git 历史。其他项目请另行准备、审查 ZIP 并独立核对摘要。移交工具仅检查 ZIP 文件头和摘要，不能识别源码内夹带的秘密，也不会解包执行。
2. 运行 npm run portable -- keygen transfer.key，设置 HETU_TRANSFER_KEY 指向该文件。密钥与包分开传输，限制文件访问权限。两端设置相同的 HETU_OWNER 和 HETU_PROJECT。
3. 发送端配置 HETU_DB、HETU_BLOBS、HETU_DEVICE（设备标识）、HETU_SOURCE_ZIP 和 HETU_SOURCE_HASH（sha256: 加小写十六进制摘要）。**此操作将冻结源库写入。** 确定交付后设置 HETU_HANDOFF=HANDOFF_READ_ONLY 并执行 npm run portable -- handoff project.pm。保存回执并清除 HETU_HANDOFF。若报告 HANDOFF_COMMITTED_USE_RECOVER，保留原路径和临时文件，用 npm run portable -- recover project.pm 恢复发布。
4. 接收端设置 HETU_PACKAGE 指向包，HETU_PACKAGE_HASH、HETU_ORIGIN、HETU_PARENT 分别使用独立可信渠道确认的 digest、origin 和 parent。首次 parent 为空时填 initial，后续核对上次交付的 id。运行 npm run portable -- receive new-project，目标必须不存在。检查 memory.sqlite、blobs 和 source.zip，重新配置本机成员、签名密钥和授权，再启动服务。私有记忆和旧授权不随数据库迁入。
5. 默认传输自包含全包。如要基于上一次收到的**完整包**发送增量，发送、接收及恢复时均额外设置 HETU_BASE_PACKAGE 和 HETU_BASE_HASH 指向同一基包及其 digest。使用同一密钥。回执中的 reusedRows、reusedBlobs 和 bytes 给出复用量和包大小。下次移交前清除两个变量重新生成全包，不能串接多个增量。

增量按新快照引用旧数据，不会自动合并两端离线写入。旧包仍可能保留后来清除的数据。发生清除后，应生成独立全包并按管理要求处置所有旧包和备份。离线工具不能自动发现其他设备的更新、撤销旧包或确认外部副本已删除。不得将旧回执当作最新授权，也不要直接覆盖工作目录。

## 两端离线分支与删除记录

在受控环境中使用同一密钥、所有者和项目。两个设备必须从同一个完整包接收，使用不同设备标识，分别完成交付冻结。保留基包、两个分支包和各自的独立可信回执。

- 设置 HETU_BASE_PACKAGE、HETU_BASE_HASH、HETU_LEFT_PACKAGE、HETU_LEFT_HASH、HETU_RIGHT_PACKAGE、HETU_RIGHT_HASH，以及 HETU_ORIGIN 和新的 HETU_DEVICE。执行 npm run portable -- merge merged.pm。成功后保留返回的两份来源摘要。接收时使用新包摘要，HETU_PARENT 为共同基包的 id。
- 当一端仅追加独立文本时，可保留另一端的历史并合入新增记忆。仅一端更新源码时采用该端的 ZIP。两端仅作相互兼容的遗忘时保留双方标记。两端源码变更不同而没有裁决、两端均有复杂历史变更或身份冲突时拒绝生成结果。保留原包，另行人工核对。当前不执行文件级三方编辑或合并两组并发投票。
- 导入旧包或合并前，将 HETU_FLOOR_PACKAGE 和 HETU_FLOOR_HASH 指向管理员独立确认的最新完整包及其摘要。缺少其清除、封禁、隐藏或来源抑制记录时会拒绝导入。若存在多个未经汇总的删除来源，请隔离副本，等待汇总后再导入。恢复已取消遗忘的记录需重新核对最新状态。
- 两项均不配置时没有外部删除记录核对。不得以此方式导入来源不明或可能过期的副本。已交付到外部的包不会被自动销毁。
