// Run from the checkout being evaluated. Keep this set separate from training.
import { pathToFileURL } from 'node:url';
const { decision } = await import(pathToFileURL(process.cwd() + '/src/coordination/advisor.ts'));
const tasks = {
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

let correct = 0;
let total = 0;
for (const [expected, examples] of Object.entries(tasks)) {
  for (const text of examples) {
    const { mode } = decision(text);
    total++;
    if (expected === mode) correct++;
    else console.log({ text, expected, mode });
  }
}
console.log({ correct, total });
