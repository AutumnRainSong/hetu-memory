"""Rebuild the embedded review network from the project root. Python 3 + scikit-learn 1.8.0."""
import json
from pathlib import Path
import subprocess
from sklearn.neural_network import MLPClassifier

# Only authored examples. User prompts and project files never enter this dataset.
samples = {
    "single": [
        "继续修改配置", "查阅分工记录", "先下载然后安装", "修复搜索", "先读方案再实现",
        "如何配置并行运行", "解释协作开发流程", "解决多人协作失败", "分析同步任务的故障",
        "查看分工按钮", "优化并行算法", "定位分配给助手时的报错", "查看两人协作进度",
        "为什么并行开发会报错", "修复拆分子任务的错误", "分析候选方案评分机制",
        "分析分工协作模块", "排查并行开发失败", "如何分别实现分页和排序", "修复分配给用户的功能",
        "修复同一文件", "解释投票选优算法", "先查看报错，然后处理", "先写代码再调试",
        "debug parallel jobs", "explain how teams work", "review the split function",
        "fix concurrent access error", "check logs then retry", "fix the voting algorithm",
        "先查阅再分别说明", "为什么分工协作失败", "先改接口，再写客户端",
        "先评审再实现", "介绍几个方案的原理", "查看分头排查的结果", "排查异常", "更新文档",
        "并行作业异常", "并行读取的内存占用", "如何在协作模式中分工", "查看拆分函数",
        "数组拆分", "先把文件拆成两份", "解释并行队列", "了解协作", "并行写入的故障",
        "拆分一个字符串", "把文件拆分成三个文件", "拆分数组", "split the file",
        "拆分字段后保存", "检查是否投票", "查看投票结果", "分析任务分配失败",
    ],
    "collaborative": [
        "两个模块分头做", "并行构建", "分工处理", "多人协同开发", "分别编写前后端",
        "分别处理页面和服务", "拆成子任务", "一个实现缓存另一个实现存储", "分配给不同人",
        "一人负责解析，一人负责展示", "先约定协议然后分工", "分工定位连接故障", "两人分头调试",
        "分别负责索引和同步", "多个助手同时改不同模块", "先同步接口再分别开发两个模块",
        "各自负责各自的模块", "拆解并分配给多个助手", "多人一起排查异常", "分头解决报错",
        "并行写两份不同文档", "同步推进接口和页面", "一人查报错一人改代码", "先设计然后拆开做",
        "split the test suites", "divide development", "work in parallel", "one writes another reviews",
        "two agents implement different modules", "collaborate on the release", "assign separate modules",
        "delegate subtasks to teams", "after setup split work", "first agree on API then work in parallel",
        "分头调试两个模块", "分别排查报错", "分工分析", "分别检查前端与后端",
        "分头分析", "分头处理", "分头检查", "先分工排查再修复问题",
    ],
    "independent": [
        "分别给出设计供我选择", "两人都试一遍", "选得分最高的", "投票表决",
        "候选模型打个分", "各写一版，互相评分", "哪个更好", "把各个候选逐一打分", "先评分再选一份",
        "各自提交提案", "每人给出一份方案", "分别提出不同的设计", "多个助手各给一份",
        "每人实现一版，互评", "让两位独立提交后评审", "选出最优解", "打分选一份",
        "评审多个方案", "比较不同的思路", "对比几种方案", "评审候选", "投票选优",
        "每人写一套再投票", "对比不同实现，采纳最佳", "各写一个版本，分别评分",
        "多种方案只采纳一种", "三套实现择优", "各自独立完成同一任务然后评分",
        "多人各做一份再选出最佳", "并行提出备选，投票", "独立设计，之后相互打分",
        "两人同时各写一份实现，择优", "多助手给候选方案打分", "挑一个最佳设计",
        "compare candidate approaches", "propose independently", "pick a winner", "vote on alternatives",
        "evaluate options", "both agents submit competing designs", "score two implementations",
    ],
    "hybrid": [
        "先各选一个方案然后拆开实现", "先提想法选好后各负责一块", "先选最佳的然后拆分实现",
        "先尝试选好再分头写", "先选优然后各负责一个系统", "先投票再分工开发",
        "先择优再分工", "先比较再协作", "先选优后并行开发", "先评审方案然后分配",
        "选定后分工开发", "确定方案后拆成子任务", "先投票后分头做", "先选出最优然后协作",
        "敲定路线后分别负责各模块", "先比较多种设计再分工实施", "先各自设计再分工",
        "先独立提交再并行开发", "先提候选方案再拆分实施", "先探索再分工落地",
        "对比方案后并行推进", "投票后协作", "选出最佳思路随后拆分成子任务",
        "各自提出方案，选好后分头开发", "先评审候选，然后分别编写代码", "选方案再分工",
        "先独立设计再分工协作", "先评审再分组并行开发", "先评审再分配给不同人",
        "compare then collaborate", "select a design then split tasks", "rank options then work in parallel",
        "choose and divide", "first evaluate proposals then split work", "choose then collaborate",
        "compare alternatives then divide implementation", "first vote then split development",
    ],
}
texts = [text for group in samples.values() for text in group]
labels = [label for label, group in samples.items() for _ in group]
extract = """
import {intentFeatures} from './src/coordination/intent.ts';
import {readFileSync} from 'node:fs';
console.log(JSON.stringify(JSON.parse(readFileSync(0,'utf8')).map(intentFeatures)));
"""
rows = json.loads(subprocess.check_output(
    ["node", "--experimental-transform-types", "--input-type=module", "-e", extract],
    input=json.dumps(texts).encode()))
model = MLPClassifier(hidden_layer_sizes=(12,), activation="tanh", solver="lbfgs",
                      random_state=42, alpha=0.25, max_iter=500)
model.fit([list(row.values()) for row in rows], labels)
data = dict(inputs=list(rows[0]), modes=model.classes_.tolist(), examples=len(rows),
            layers=[dict(weights=w.T.round(6).tolist(), bias=b.round(6).tolist())
                    for w, b in zip(model.coefs_, model.intercepts_)])
Path("src/coordination/reviewer.json").write_text(
    json.dumps(data, separators=(",", ":"))+"\n", encoding="utf-8")
