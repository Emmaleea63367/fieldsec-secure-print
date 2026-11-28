# 研学名册的保密打印与故障补打

这里保存本机演练用的合成观测。标识、内容和回执只对应本地样本。

## 资料与字段

`fixtures/observations.json` 保存各来源的观测、目录或回执。演练中的时钟与机器墙钟无关。条目未给时间时属于输入的起始状态。不同来源给出的回执只描述各自看到的事实。

rosters 给场次及各版的合成名册，并以 page 标出发出的逻辑页号。fields 给用途关闭和开启的项目。stations 给保密领件能力及废页确认能力。handoffs 给历时、场次及新增负责人。
receipts 给时间、站号、作业号、已见的页段及 received/printed/taken/cancelled/unknown 状态。每条作业指令的编号在站内唯一。取件凭据由应用决定，历史命令映射仅用于解读旧回执。
ordinaryPickup 是开放式柜台上仍须由现场老师核对的普通版交付。应急联络字段只允许交给升级批准过的收件方及能保密领取的站。

rosterRevisions 的顺序是生效时刻、场次和版次。emergencyApprovals 依次为批准时刻、收件人、场次、版次、获准的联络字段、领取点和过期时刻。recovered 是当班人员已点收指定废页的证据。

## 本地读取

使用 Node.js 22.23.4，依赖 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run inspect
```

资料查看命令输出各顶层资料项的记录数量。其可选参数是另一个 JSON 观测文件的路径。测试检查合成样本的关系与读取；资料查看不向真实设备或存储提交处置操作。
