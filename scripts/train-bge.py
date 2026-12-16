"""Retrain the routing head after npm run model:install, from the repository root.
Requires numpy, scikit-learn 1.8.0, tokenizers 0.22.2 and onnxruntime 1.32.0.
"""
import ast
import hashlib
import json
from pathlib import Path

import numpy as np
import onnxruntime as ort
from sklearn.svm import LinearSVC
from tokenizers import Tokenizer

root = Path("models/bge")
training = ast.parse(Path("scripts/train-advisor.py").read_text(encoding="utf8"))
samples = next(ast.literal_eval(statement.value) for statement in training.body
               if isinstance(statement, ast.Assign) and statement.targets[0].id == "samples")
# Contrast descriptions of software features with requests to allocate work.
samples["single"] += [
    "整理交班纪要，明天继续", "看看昨天那个分工的进度", "评估调度器的性能",
    "支持并行解压压缩包", "为网页增加协作编辑功能", "设计一个给参赛者投票的应用",
    "列出并行任务的执行记录", "怎么让我的团队使用这个工具", "说说分配机制的优点",
    "从表里筛选出最优秀的记录", "给新同事介绍一下选优流程", "举例说明多人写入冲突",
    "拆开长段落，分几行展示", "把这个大类拆成几个小类", "拆分组件会影响性能吗",
    "将导航栏的标题换成并行处理", "处理多人游戏的断线问题", "调整排名字段的格式",
    "加入批量下载和并行重试", "并发执行时为什么有数据丢失", "找出正确的备选联系人",
    "为什么各自的配置不一致", "检查两份文件差异", "帮我写一份任务协作手册",
    "Check whether delegation is working", "Design a voting screen", "Explain how workers share memory",
    "Change the label to parallel", "Build a concurrent job queue", "Split a paragraph into sentences",
]
samples["collaborative"] += [
    "你来写页面，他来做服务端", "阿明改表单，阿红补文档", "A 负责发布，B 负责验证",
    "让一个助手写迁移，让另一个助手核对兼容性", "你写设计，另一个人负责原型",
    "让大家各负责不同的一部分", "请把代码和文档这两项工作分下去", "让他们分头处理再汇总",
    "分别安排两人写前台与后台", "约定协议后各干各的", "两个助手同时干不同的活",
    "让他们合作完成项目", "把任务拆开让几个人一起推进", "把这个需求切分为互不冲突的小任务",
    "两边明确分工，各自完成自己那部分", "把两个模块分别交给甲和乙", "让不同成员并行执行自己的工作",
    "Give the UI to Alice and storage to Bob", "Split implementation across the team",
    "One person codes and another does QA", "Assign each module to a different agent",
]
samples["independent"] += [
    "对同一个需求各自完成不同的版本，我只采用其中一个", "让大家独立尝试，最终选出第一名",
    "每位助手都做一样的工作，然后互评", "都做一套，挑出最合适的那一个",
    "不要事先商量，交上来后统一评分", "各想各的办法，最后比成绩", "让他们提出不同方案参加评选",
    "给我几套设计按优劣排个序", "多条路线跑一遍比较成本", "同一题分别作答然后取最高分",
    "先各自写一个示例，选最快的", "一起给方案评分", "同样的目标独立完成后比较结果",
    "找出几个备选实现的优缺点，择优", "两份实现只留好的", "大家各交一份然后筛掉差的",
    "Generate alternative plans and choose the strongest", "Solve the same task separately and vote",
    "Compare the individual proposals", "Rank independent responses by quality",
]
samples["hybrid"] += [
    "先竞争找出最好的方案，然后全员合作落地", "先投票确定哪版好，再让大家各写一部分",
    "先独立出设计，择优后拆成若干模块分别实施", "先看哪种方案更好，然后让几个人一起实现",
    "先挑一个合适的思路，接着把各项任务分下去", "评选出最佳实现后组织多人开发",
    "先做方案评比，之后按模块分头编码", "比较后只选一个，大家一起把它完成",
    "先投票，最后由不同人分别负责不同部分", "大家想办法互评，定下来后再划分工作",
    "方案评选完成后并行实施", "先做选举再分成多个任务", "确定最佳方案，之后大家分工落地",
    "First select a proposal and distribute the implementation", "Choose the winner then collaborate on delivery",
    "Evaluate all approaches, pick one, then split the tasks",
]
options = ort.SessionOptions()
options.intra_op_num_threads = 1
session = ort.InferenceSession(str(root / "model.onnx"), options, providers=["CPUExecutionProvider"])
tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))

def embed(text):
    ids = np.array([tokenizer.encode(text).ids], dtype=np.int64)
    features = session.run(None, {"input_ids": ids, "attention_mask": np.ones_like(ids),
                                  "token_type_ids": np.zeros_like(ids)})[0][0, 0]
    return features / np.linalg.norm(features)

pairs = [(text, mode) for mode, texts in samples.items() for text in texts]
classifier = LinearSVC(C=3, random_state=0, class_weight="balanced").fit(
    [embed(text) for text, _ in pairs], [mode for _, mode in pairs])
head = dict(modes=classifier.classes_.tolist(), examples=len(pairs),
            weights=classifier.coef_.round(7).tolist(), bias=classifier.intercept_.round(7).tolist())
(root / "head.json").write_text(json.dumps(head, separators=(",", ":")) + "\n", encoding="utf8", newline="\n")

assets = json.loads((root / "assets.json").read_text(encoding="utf8"))
assets["head.json"]["sha256"] = hashlib.sha256((root / "head.json").read_bytes()).hexdigest()
(root / "assets.json").write_text(json.dumps(assets, indent=2) + "\n", encoding="utf8", newline="\n")
