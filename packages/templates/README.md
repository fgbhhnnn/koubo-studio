# @koubo/templates

Koubo Studio 的一等口播模板，给导入口播和编辑器共用。

当前模板：

- `classic-performance` — 改编自 adu-motion-video 的已发布镜头包（MIT）。一键出片时会按转写节拍把「主张 / 拆解 / 证据」单位排到时间线上，文案写入镜头槽位，并把清单里的语义锚点绑到本期逐词时码上：动作窗保持源编舞 1x，只在可停留的间隙拉长或缩短，再包成 `window.film.frame(t)`。对不上锚点的单位会被跳过，不会用原片演示时间凑数。官方角标默认关闭。`preview.svg` 是选模板时展示的静态效果图（字幕条与插图槽布局）。未附带官方 MotionGit `.motion` 包。口播出片时会写入面部窗裁切（有便携 Python 时做追踪，否则宽构图回退），证据单位使用专用证据板，槽位文案按完整子句换行。
- `illustration.html` — 插图槽页面。

口播管线（`packages/koubo`）用 `buildProject` 把这些模板写进工程的时间线和 `scenes/`。以后加新风格时，在这个包里加目录、登记 `catalog.json`，管线和编辑器就会看到，不必再在 ingest 结尾临时拼一份 HTML。

这些模板的格式和 `packages/editor/library/templates` 里的 OpenFilm 片头片尾 starter（`saved.json` + 海报）不同，不要混用同一套画廊格式。

## 编写新模板的时间契约

每个可套用到不同口播的镜头单位，清单里都必须声明：

- `cues`：语义或关键词锚点，含源编舞时钟上的 `at`，以及 `kind` / `required`。套用时用本期口播的逐词时码（`phrase` / `line` / `at` / `frame`）绑定，不能回填源片演示时间。句级字幕不够给句内某个词定时。
- `motionWindows`：必须保持原速（1x）的动作区间。目标片长短了装不下就拒绝或换组，不要整段线性拉伸。
- `minFrames` / `maxHoldFrames`：最短输出时长，以及窗口之外最多可延长的停留。
- `slots`：可替换的文字 / 媒体；填文案不会自动改出字时间，时间由上面的锚点和动作窗编译成 `time_map`。

预览和导出共用同一份 knot 时钟：口播、字幕走输出时钟，镜头动画走映射后的源编舞时钟。没有 `cues` 的旧模板才回退为只按动作窗 1x 映射。不要为每个字幕槽另写一份出字时间表来拉伸动作。实现见 `timed-scene.mjs`（移植自 adu-motion-video `adapt_project.py`，MIT）。
