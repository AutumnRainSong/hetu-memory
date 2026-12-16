// Ordered inputs shared by the offline trainer and the packaged reviewer.
const cues = {
  diagnose: /排查|分析|定位|修复|解决|修好|调试|debug|fix|diagnos|troubleshoot/,
  explain:
    /解释|说明一下|区别|含义|想知道|讲讲|看看|为什么|如何|怎么|查看|检查|查阅|了解|介绍|explain|why|how (?:do|does|to)|review the/,
  subject:
    /异常|失败|暴涨|占用|卡住|报错|故障|问题|按钮|日志|机制|算法|原理|超时|死锁|崩溃|错误|crash|error|bug\b|failure|algorithm|timeout/,
  sequence: /先|之后|然后|随后|再|完成后|first|then|after|once/,
  divide: /(?<!区)分工|分头|分配给|分派|不同助手|不同人|分给|split|divide|delegate/,
  concurrent: /并行|同时|同步(?:开发|推进)|parallel|concurrent|simultaneous/,
  teams:
    /一起|多人|协作|合作|协同|多助手|多个助手|几个助手|两位|两人|both agents|two agents|collaborat|teams? working/,
  roles:
    /负责.{0,60}负责|归.{1,40}交给|一人.{1,60}一人|一个.{1,60}另一个|甲.{1,60}乙|(?:claude|codex).{1,80}(?:codex|claude)|one .{0,50}another|one .{0,50}other/,
  separate:
    /分别(?:负责|实现|开发|处理|改|做|写|编写)|各负责|各管|分开(?:实现|开发|负责)|各自负责|separate modules/,
  parts: /子任务|拆(?:解|开|分|成)|不同模块|不同功能|subtasks|different modules/,
  propose:
    /都试|各自|各给|各提|各做|各写|每人|独立(?:提出|设计|提交|给出|完成同一)|分别(?:提出|给|拟)|independently|competing/,
  alternatives:
    /候选|备选|多种|几种|(?:[两三多几]|不同)套|[多几三两]个方案|不同(?:的)?(?:设计|思路|方案)|alternatives?|options|candidates?|proposals|designs/,
  compare: /对比|比较|比选|选优|择优|评审|评估方案|compare|evaluate|rank/,
  select:
    /选定|选完|选最|敲定|定稿|选出|确定方案|挑|选好|选一(?:份|套|种|个方案|个版本|个设计|个最佳)|取最|最佳|最优|胜者|采纳|胜出|winner|choose|select (?:a |the )?(?:best|design|solution|option)|pick (?:a |the )?(?:best|design|winner)/,
  vote: /投票|评分|打分|打个分|得分|互评|vote|score (?:the |two )?(?:solutions|proposals|implementations)/,
  deliver:
    /开发|实施|落地|实现|编码|编写|写|开工|推进|构建|交付|implement|build|develop|\bwork\b|\bcode\b/,
  assignment:
    /分头(?:排查|检查|调试|分析|处理)|分别(?:排查|检查|定位)|分工(?:排查|分析)|各自排查|split the work/,
  object:
    /(?:函数|数组|文件|字符串|表格|模块).{0,4}拆(?:成|分)|拆分.{0,8}(?:表格|单元格|文件|函数|字段|字符串|订单|数组|单词)|split (?:a |the )?(?:file|string|array)|区分工作|任务分配(?:失败|机制)/,
  competition:
    /哪个(?:更|快|好)|得分最高|都试|互评|择优|胜出|各.{0,10}(?:一版|一份|一套)|(?:选|挑|评分|投票|打分|打个分).{0,8}(?:一份|最高)|候选.{0,12}打|分别给出|competing|independently/,
  afterChoice:
    /(?:探索|比选|比较|挑选|选优|择优|选定|选完|选最|确定|敲定|评审|投票|选出|选好|选方案|定稿|选择|compare|choose|pick|rank|evaluate|select).{0,100}(?:后|随后|再|然后|then|and ).{0,60}(?:各负责|分工|分头|分派|分配|拆|并行|协作|分别|split|divide|parallel|collaborat)/,
};
export function intentFeatures(input: string) {
  const line = input.replace(/\s+/g, ' ');
  return Object.fromEntries(
    Object.entries(cues).map(([key, pattern]) => [key, Number(pattern.test(line))]),
  );
}
