> 本目录改编自 adu-motion-video 的 `packs/classic-performance@1.0.0`（MIT）。官方角标默认关闭，口播与 BGM 不要在镜头页里播放，由时间线音轨负责。不要把 MotionGit 官方 `.motion` 包再分发到本仓库。

# A · 原片节奏

`classic-performance@1.0.0`

保留错峰、邻卡回应、轻微超调、人物接镜和稳定读字。每组保留独立初始化及完整动作序列。

| 组 | 何时用 | 何时换组 | 必要素材 | 当前新内容证据 |
|---|---|---|---|---|
| claim-into-container | 主张形成方法容器，分发给三个对象，再给出证据与回应 | 新稿没有方法/对象/后果关系；仅需要一句标题 | 本期真人口播；文字 | 开源开场 20.233 秒，作者确认短段成立 |
| evidence-focus | 先展示真实过程，再观察三处变化，最后展示结果 | 没有可展示的实际素材；把想象画面当证据 | 三段 16:9 实际视频 overview/detail/result | A 完整工具新片中的实际仓库展示，由作者确认成立 |
| decompose-and-consolidate | 将三个支点分解、记录，再合为可回看的方法容器 | 数量不为三；三项没有归纳关系 | 本期真人口播；文字 | A 完整工具新片及交叉生活短段已由作者确认成立 |

claim 的 inputs：chapter/label，claim，container，receivers[3]，proof，response。证据组提供 entry/claim、observations[3]、conclusion，以及 evidence 的视频与窗口标题；detail 明示 2.4× 播放，结果停留按契约记录。分解组提供 question/concept/explanation、parts[3]、result，以及分解/归纳标题。精确字段看 macro-spec 的示意输入与清单。

环境：macOS，横屏 1920×1080，60fps；Node/Chrome/FFmpeg 与本 Skill 的 requirements-runtime.txt。中文使用本机 PingFang SC，等宽字使用本机 `/System/Library/Fonts/SFNSMono.ttf`；包不分发这两种系统字体。未验证 Windows/Linux、其它画幅或替代字体。

包内只有代码、样式、声音配方与示意配置，按仓库 MIT 许可分发。原作者的口播、人脸、头像、录屏、字幕、作品墙和字体文件均不随包分发。来源修订与单元哈希在 manifest 中；代码中的 sourceText 是跨度校验依据，不是新片文案默认值。

先运行 `bash scripts/pipeline.sh setup` 与 `doctor`，再 `macro-spec 包ID@版本 新配置.json`。保留需要的组，填写本期品牌、总帧数和各组 inputs/cues，用 `macro-build` 创建新工程。所有文字容量、最短帧数、额外停留上限与受保护窗口在清单；超过容量会拒绝。事件 at 为整片输出秒数，不能为匹配台词而强行改变原速动作。inputExample 是读书笔记的内容示意；缺素材的 null 必须换成本期有权使用的素材。

口播与真实视频按输出时钟运行；保护动作按源编舞时钟运行。video 输入 `{path,offset}` 的 offset 是原视频秒数。播放区间在槽的 playback 中，准备的真实帧数与允许的末帧停留写入新工程 mediaClocks。长度不够须换录屏或换分镜，不自动循环。

新字幕使用本期 SUBS 数据：`[{t0,t1,zh,en,sp:[[start,end,weight],...]}]`，写入 `const SUBS=...;` 的本地 JS，以 `--subs-js` 传入。sp 是显示进度，不是自动取得的词级对齐；只有句级时间时不声称某个词的实际起点。

每组原样运行、参数调整、新桥接与内部重写应分别记入本片复用记录。若需要桥接，可在生成工程写有边界的本期片段并记录来源与检查；不要改包中已冻结的单位或绕过容量错误。各组可独立起始，但跨组接缝仍须按完整新稿检查；没有默认保证任意相邻组都连续。声音会按选择重合成、SFX 绑定原动作并重映；最终混音与编码文件要实际试听和测量。

当前版本 1.0.0 仅将这三个已在新内容使用的组标为 stable，范围为已验收的 macOS 横屏 1080p60。A 完整新片 99.5 秒与交叉生活短段由作者确认成立；A/B 生产流程的独立使用证据来自未参与提炼的 B 完整新片，未宣称 A 每组另有独立作者的新片。严格浏览器检查仍保留两处边缘栅格差异，正常速度审片认可不改写自动检查。详见 review.json。

## Koubo Studio 接入

Koubo 的口播一键出片会读取 `units-manifest.json`（整理自本包 1.0.0，MIT，含清单中的 `cues` / `motionWindows` / `semanticUse`），按转写节拍把三个单位排进 `film.html`，并替换镜头里的占位文案。套用时把每场必填语义锚点绑到本期逐词时码，再编译 knot 时钟：保护动作窗保持源编舞 1x，只在窗口之间的停留区拉长或缩短；锚点对不上或动作窗装不进目标时长时跳过该单位，不猜时间、不拉伸动作。预览和导出共用这条时钟，SFX 也按同一张 `time_map` 重映。官方面标默认关闭。真人窗口用时间线上的干净口播轨同步画面，并按面部轨裁切说话窗口（无追踪时回退为宽构图）。证据镜头写入专用的屏幕风证据板，而不是复用本片插图或一张纯文字卡。槽位文案按完整子句/句子断开，避免大字号从画面溢出。中间层字效仍按源编舞相对节奏播放（这是阿杜原契约，不是逐字对词）。
