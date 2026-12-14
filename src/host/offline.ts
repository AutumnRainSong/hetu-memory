import { sha256 } from '../storage/blob-store.ts';
import { unit } from '../storage/persist.ts';

// Random indexing over an explicitly supplied reference corpus. Never train on private project rows.
const examples = [
  '任务交接 接手 继续工作 交班 未完成任务 handoff takeover resume',
  '检索 查找 召回 搜索 查询 向量 search retrieval find recall',
  '登录 身份 授权 访问 权限 token authentication login permission',
  '删除 清除 擦除 移除 防复活 purge delete remove erase',
  '迁移 搬迁 换设备 导入 导出 transfer migration import export',
  '备份 恢复 还原 快照 backup snapshot recovery restore',
  '故障 失败 异常 错误 崩溃 failure error exception crash',
  '数据存储 记忆 数据库 持久化 memory database persistence storage',
  '测试 验收 验证 质量 检查 test validation quality acceptance',
  '速度 性能 延迟 耗时 优化 latency speed performance slow',
  '审批 决策 提案 裁决 审核 decision proposal review approval',
  '部署 发布 上线 交付 版本 release delivery deployment',
  '同步 更新 合并 冲突 merge sync conflict update',
  '模型 推理 嵌入 语义 向量 embedding inference model semantic',
  '隐私 私有 保密 加密 私人 privacy private secret encryption',
  '并行 协作 分工 多人 协同 parallel collaboration teamwork',
  '成本 预算 费用 开销 cost budget pricing',
  '归档 精简 冷存储 压缩 archive minimize compression',
  '会话 摘要 提炼 概览 总结 summary digest conversation',
  '界面 看板 仪表盘 页面 布局 dashboard interface layout screen',
];
export function features(text: string) {
  const chunks =
    text
      .slice(0, 32768)
      .normalize('NFKC')
      .toLowerCase()
      .match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? [];
  const out = new Set<string>();
  for (const part of chunks) {
    if (!/\p{Script=Han}/u.test(part) || part.length === 1) out.add(part);
    else
      for (let n = 2; n <= 4; n++)
        for (let i = 0; i + n <= part.length; i++) out.add(part.slice(i, i + n));
    if (out.size >= 4096) break;
  }
  return [...out].slice(0, 4096);
}
function project(v: Float32Array, key: string, weight: number) {
  const hex = sha256(key).slice(7);
  for (let i = 0; i < 32; i += 4) {
    const value = parseInt(hex.slice(i, i + 4), 16);
    v[value % v.length] += value & 32768 ? weight : -weight;
  }
}
export function offlineModel(corpus = examples) {
  if (
    !Array.isArray(corpus) ||
    !corpus.length ||
    corpus.length > 10000 ||
    corpus.some((t) => typeof t !== 'string' || !t.trim() || t.length > 2048)
  )
    throw Error('INVALID_CORPUS');
  const contexts = new Map<string, number[]>();
  for (const [i, line] of corpus.entries())
    for (const term of features(line)) {
      const list = contexts.get(term) ?? [];
      list.push(i);
      contexts.set(term, list);
    }
  const modelId = sha256(JSON.stringify(corpus));
  return {
    id: 'random-index-v1:512:' + modelId,
    async encode(text: string) {
      const v = new Float32Array(512),
        weights = new Map<number, number>();
      for (const term of features(text)) {
        const list = contexts.get(term);
        project(v, 'word/' + term, list ? 0.45 : 0.65);
        if (list)
          for (const id of list)
            weights.set(
              id,
              Math.max(weights.get(id) ?? 0, Math.log(1 + corpus.length / list.length)),
            );
      }
      for (const [id, weight] of weights) project(v, 'context/' + id, weight);
      if (!v.some(Boolean)) project(v, 'raw/' + text, 1);
      return unit(v);
    },
  };
}
