// Run from the checkout being evaluated. Keep this set separate from training.
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
const root = process.cwd() + '/src/coordination/';
const path = existsSync(root + 'semantic.ts') ? 'semantic.ts' : 'advisor.ts';
const engine = await import(pathToFileURL(root + path));
const decision = engine.localDecision ?? engine.decision;
const original = {
  single: [
    '先读一下上周记录，然后接着干',
    '帮我解释为什么并行加速反而慢',
    '把一段文本拆成多个句子',
    '请单独完成订单页的改版',
    '怎么禁用多人协作',
    '修复两个线程同时提交事务的错误',
    '给我查看一下选优后的日志',
    '上次我们已经做到了哪儿',
    'Find the cause of parallel execution errors',
    'Read the changelog then upgrade the database',
  ],
  collaborative: [
    '你俩分别负责工具栏和编辑区',
    '两名同事分头排查权限和缓存',
    '把迁移分成三个子任务，各管一个',
    '由甲处理发票，乙处理报表',
    '同时开发移动版与网页版',
    '你负责回归，我负责集成',
    '让两名助手并行完成授权和搜索两个功能',
    '先约定输出格式，之后分别写入和导出',
    'One builds the parser, another writes tests',
    'Split the migration across the available agents',
  ],
  independent: [
    '每人提交一种思路，再决定用哪种',
    '几个助手各自把这段提示词优化一遍再互评',
    '请给三个候选解法并挑出最可靠的',
    '请分开尝试不同路线后按成本排序',
    '针对同一个需求独立设计并打分',
    '对比几种不同的数据压缩策略',
    '给三套草稿投票',
    '两个人都做一遍，最后留下一个',
    'Rank alternative database engines',
    'Have the agents independently suggest solutions',
  ],
  hybrid: [
    '先比较各自的原型，再分配给不同助手开发',
    '先选出最可靠的存储设计，再把它拆成任务',
    '多种架构先评审，决定后分头做',
    '先确定入选方案再协作实施',
    '各自提交，投票后分工写代码',
    '先选定模型再让前后端并行实现',
    '先独立探索，择优后分头推进',
    '先选赢家，接下来多人合作',
    'Pick the best design then split development',
    'First compare approaches then collaborate on the release',
  ],
};

// Frozen after the first semantic routing policy. These are authored scenarios.
const scenarios = {
  single: [
    '接着上次做到一半的事情往下做',
    '分工建议的模型放在哪个目录？',
    '编辑一份多人联机操作指南',
    '把一个很长的章节拆分成四个小节',
    '你帮我看看并行度这个参数设置多少合适',
    '我想知道为什么两个助手看不到同样的内容',
    '候选列表的第一条数据不显示',
    '在商店的商品详情页里增加评分功能',
    '用户的消息可否同时保存在两个地方',
    '把上传目录分成源文件和临时文件',
    '考虑下项目里共享内存的并行读写效率',
    '帮我想办法把这篇文章里的分工协作改成协同',
    '你能读一下后台的错误日志吗',
    '独立完成，不需要叫其他人',
    '让我们先把项目架构搞清楚再写代码',
    '几个方案的优劣已经评估完了，直接按第二套实现',
    '把投票按钮放在右侧导航条',
    '帮我梳理选举方案的版本历史',
    '把并行改成串行后速度怎么样',
    '各自的私有信息会被其他助手看到吗',
    'Compare two timestamps in JavaScript',
    'Add a parallel download option',
    'Help me split a CSV into chunks',
    'Explain how work is distributed in the current build',
  ],
  collaborative: [
    '你们按模块划分工作，完成后合并',
    '员工一改登录，员工二改注册',
    '请两个助手各负责一部分修改',
    'API 和页面分两拨人同时做',
    '让 Claude 写代码，Codex 做复核',
    '一起把项目做完，一个主开发另一个做测试',
    '这个任务可以安排多人分工，先列出各自的工作',
    '分头做报表和数据清洗',
    'Alice handles the frontend and Bob handles the backend',
    'Work in parallel on the backend and developer guide',
  ],
  independent: [
    '两个人都各自写一份实现，再根据速度选一个',
    '每个人都交一个版本，互相评价',
    '各组独立提交设计，最后根据评分选取最优方案',
    '我要每个助手各出一版产品介绍，最后我来挑',
    '让他们独立做，最后只要一个最好的答案',
    '这个问题有多种解法，给出备选并择优',
    '不同的人各试一种办法，按效果挑一份',
    '各自作答，最后统一打分',
    'Generate several competing designs, then vote',
    'Both assistants should attempt the same job and we will choose one',
  ],
  hybrid: [
    '先评选出最好的方案，然后协作完成实现',
    '你们独立做原型，投票之后分工写代码',
    '先比较几个版本，胜出的设计交给两人并行开发',
    '先决定采用哪一套做法，然后分人执行',
    '先选一个方案再分成两组开工',
    '每人给一个思路，最后选定方案分头做',
    '先择优选出模型，然后分别负责推理和界面',
    '先找出最合理的架构再拆解任务并协作',
    'Select a design first then split coding across agents',
    'Evaluate competing plans and then divide the work',
  ],
};

for (const [group, tasks] of Object.entries({ original, scenarios })) {
  let correct = 0;
  let total = 0;
  let falseParallel = 0;
  let checked = 0;
  for (const [expected, examples] of Object.entries(tasks)) {
    for (const text of examples) {
      const result = await decision(text);
      if (result.semantic === 'adjusted' || result.semantic === 'checked') checked++;
      total++;
      if (expected === result.mode) correct++;
      else {
        if (expected === 'single') falseParallel++;
        console.log({ text, expected, mode: result.mode });
      }
    }
  }
  console.log({ group, correct, total, falseParallel, checked });
}
