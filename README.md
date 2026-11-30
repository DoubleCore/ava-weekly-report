# AVA 开源仓库周报（GitHub Actions 版）

用 [AVA](https://ava.antv.vision/zh/) 的 GitHub 数据源 + GitHub Actions，每周自动生成一份 Markdown 周报，统计指定开源仓库过去一周的 Issue / PR 动态。

## 特性

- 每周自动生成（周一 09:30 北京时间），也支持手动触发（Actions → Run workflow）。
- 换一个仓库名即可复用：修改 `REPO` 环境变量（默认本仓库）。
- 报告内容：
  - 本周合并的 PR 数与列表
  - 本周新开 / 关闭的 Issue 数与列表
  - 至今未指派负责人且开放最久的前 5 个 Issue
  - 每周活跃贡献者
  - 每天合并 PR 数的字符图
- 报告写入 `reports/<日期>.md`，并上传为 GitHub Actions Artifact。

## 快速开始

1. Fork / 复制本仓库。
2. 若分析其它仓库，编辑 `.github/workflows/weekly-report.yml` 或手动运行时设置 `REPO` 为 `owner/name`。
3. Actions 页面点击 **Run workflow** 立即生成一次；或等每周计划触发。
4. 打开 `reports/` 下最新 Markdown 查看周报；或下载 Artifact。

## 核对方法

报告的每项统计都来自 GitHub 公开 API（AVA 的 `github` 数据源内部的 issues/pulls 表），可与 GitHub 页面记录对照：
- 「本周合并 PR」对应仓库 Pull requests 页 `Merged` 标签。
- 「未指派且开放最久 Issue」对应 Issues 页筛选 `is:issue is:open no:assignee sort:created-asc`。
- 每日合并 PR 数可在仓库 Network/Insights 页核对。

## AI 使用说明

- 本仓库使用 AVA（AI 辅助数据分析工具）读取 GitHub 数据并生成查询。
- 生成脚本中不含模型密钥；读取的均为 GitHub 公开数据。
- 每个统计均保留 AVA 生成的 SQL 查询（见 `scripts/generate-report.js` 内注释），便于人工核对。
- 本项目未调用付费模型；如需语义分析可配置 `ANTHROPIC_API_KEY`（可选）。

## 目录

- `.github/workflows/weekly-report.yml` — GitHub Actions 工作流（每周 + 手动触发）
- `scripts/generate-report.js` — 用 AVA GitHub 数据源拉取数据并生成 Markdown 周报
- `reports/` — 生成的周报（自动提交）