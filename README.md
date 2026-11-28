# 研学名册的保密打印与故障补打

这里保存本机演练用的合成观测。标识、内容和回执只对应本地样本。
配套的协调工具只在本机内存中读取观测、计算计划与风险；真实设备用合成打印台回执表示。

## 资料与字段

`fixtures/observations.json` 保存各来源的观测、目录或回执。演练中的时钟与机器墙钟无关。条目未给时间时属于输入的起始状态。不同来源给出的回执只描述各自看到的事实。

rosters 给场次及各版的合成名册，并以 page 标出发出的逻辑页号。fields 给用途关闭和开启的项目。stations 给保密领件能力及废页确认能力。handoffs 给历时、场次及新增负责人。
receipts 给时间、站号、作业号、已见的页段及 received/printed/taken/cancelled/unknown 状态。每条作业指令的编号在站内唯一。取件凭据由应用决定，历史命令映射仅用于解读旧回执。
ordinaryPickup 是开放式柜台上仍须由现场老师核对的普通版交付。应急联络字段只允许交给升级批准过的收件方及能保密领取的站。

rosterRevisions 的顺序是生效时刻、场次和版次。emergencyApprovals 依次为批准时刻、收件人、场次、版次、获准的联络字段、领取点和过期时刻。recovered 是当班人员已点收指定废页的证据。

## 协调规则

- 可印字段按场次、用途、对象限定。普通版严格取 `fields.normal`；应急版包含
  `fields.emergency` 中非受限的基础字段，受限字段只有被该次批准点名才开放。
  批准只对指定领取人、场次、版次、领取点和有效期生效；换人、换版、换站或过期都要新批准。
- `received` 只表示设备收下作业，`unknown` 什么也不证明。每页以最后一次回执为准：
  只有 `printed`（明确出纸）和 `taken`（明确领件）构成完成证据，`taken` 才算交付。
  先印后撤销、先领后点收都按最后一态计算。
- 领件前核对领取人仍是当前带队人、作业收件人一致、版次仍是当前生效版。
  名册更正后，旧版作业只能清点/收回，不能当新名单领取。
- 补打只能是原作业同一版次的页子集，字段取“新请求允许字段 ∩ 原作业获批字段”，
  不会借补打把旧授权扩大成名册全部字段，也不会把已领走的页默认再印。
- 换到备用设备时，旧站能否撤销、已领过哪些页、新站能否保密领取共同决定可印内容：
  旧站无废页确认能力时，任何可能留纸的敏感页都阻止静默补打，并给出需当班清点的重复页范围；
  旧站能撤销时，先撤销/点收再重新计划，重复范围才可收敛。
- 换人后原带队人都会被拒绝领取，即使设备已经出纸。迟到的 `printed`/`taken` 回执可追到
  真实页、当前收件人和待收回范围。
- 应急作业不阻塞普通名册的实际使用；普通版交付不等待应急结案。

## 本地读取与演练

使用 Node.js 22.23.4，依赖 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run inspect
```

资料查看命令输出各顶层资料项的记录数量。其可选参数是另一个 JSON 观测文件的路径。
测试检查合成样本的关系与读取；资料查看不向真实设备或存储提交处置操作。

`tools/print-coordinator.mjs` 是本地演练命令（也可 `npm run coordinator -- <参数>`）。
它只读资料并在内存中推演，不会提交真实打印或处置。

```sh
# 老师视图：可领份数、版次、地点；被阻止的领取与原因
node tools/print-coordinator.mjs teacher --teacher teacher-b

# 安全视图：未交到正确人手中的纸件、重复范围、可核对的作业记录
node tools/print-coordinator.mjs safety

# 换人后迟到的出纸/领件回执
node tools/print-coordinator.mjs late

# 打印计划（只回传允许字段）与补打/换机风险评估
node tools/print-coordinator.mjs plan --teacher teacher-b --session river --revision v2 \
  --purpose emergency --station desk --at 21
node tools/print-coordinator.mjs reprint --source desk/j5 --teacher teacher-b --session river \
  --revision v2 --purpose emergency --station desk --at 27

# 在内存中演练领件、撤销、点收与回执登记
node tools/print-coordinator.mjs claim --station desk --job j5 --teacher teacher-b --at 26
node tools/print-coordinator.mjs cancel --station desk --job j5 --pages 2 --at 26
node tools/print-coordinator.mjs recover --station desk --job j5 --pages 2 --at 26
node tools/print-coordinator.mjs receipt --station desk --job j5 --pages 2 --status printed --at 27
```

省略 `--at` 时取资料中最晚的真实事件时刻（批准的过期时刻只是期限，不算“现在”）。
被安全规则拒绝时进程以退出码 2 结束，并在标准错误给出规则代码。
