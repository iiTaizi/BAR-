# 一线 · 桌面任务条

把当前任务和下一步留在桌面上。切换任务前记下停在哪里，回来时点「继续」，就能从上次的位置接着做。

![收起时的任务条](screenshots/widget-v6-collapsed.png)

## 运行演示版

这是 Windows 桌面源码演示版。请先安装 Node.js 24 和 Git，首次安装需要联网下载 Electron。

```powershell
git clone https://github.com/iiTaizi/BAR-.git
cd BAR-
npm ci
npm run setup
npm start
```

首次启动会生成 5 条示例任务。以后可以直接双击 `start-attention-bar.cmd`。

## 试一次任务切换

1. **记下进度**　点开任务条，编辑「停在这里」和「当前步骤」，改动自动保存在本机。
2. **推进一步**　点「完成这一步」，输入下一步并按 Enter。同一线程继续进行，之前的步骤可以在推进记录中查看。按 Ctrl + Z 撤销最近一次操作。
3. **临时切换**　点待做任务的「继续」。原来的任务回到待做，保留停留位置。
4. **结束线程**　打开「···」选择「结束线程」，或拖动六点手柄到「已完成」。

![展开后的当前任务和待做列表](screenshots/widget-v6-expanded.png)

## 搜索与速记

应用运行时按 **Ctrl + Alt + K**，窗口内按 **Ctrl + K**。输入关键词，用方向键选择并按 Enter 切换。没有匹配项时，Enter 会新建任务。有匹配项时按 Ctrl + Enter 直接新建。

![搜索与速记](screenshots/widget-v6-quick.png)

长按顶栏移动窗口。拖动顶栏右边缘调宽，双击恢复默认宽度。宽度会自动保存。点右上角的减号可隐藏到托盘，右键托盘图标可切换置顶或停止后端并退出。

## 本地数据与开发

任务保存在项目的 `data/` 目录，本地服务只监听 `127.0.0.1:47821`。窗口和命令行共用同一份数据。关闭窗口后，后端可以继续运行。

```powershell
node cli/attention-bar.mjs list
node cli/attention-bar.mjs add "整理本周笔记"
npm test
```

查看 [CLI 与 HTTP 接口](docs/agent-api.md) 以及 [本地字体与许可](app/widget/fonts/README.md)。本项目主要在 Windows 上验证，其他平台尚未验证。
