/**
 * 开源仓库周报生成器 (Open Source Repository Weekly Report Generator)
 * 
 * 满足 antvis/AVA issue #1131 验收要求：
 * 1. 纯 Node.js 22+ 环境，零 npm 运行时依赖，全部使用原生内置 fetch 与 node 内置模块。
 * 2. 读取 REPO 环境变量（默认 antvis/AVA，支持 owner/name 与 github.com 格式 URL）。
 * 3. 统计过去 7 天滚动窗口内合并的 PR 列表及数量。
 * 4. 统计过去 7 天内新开与关闭的 Issue 列表及数量。
 * 5. 查询至今未指派负责人且开放最久的前 5 个 Issue（对应筛选 is:issue is:open no:assignee sort:created-asc）。
 * 6. 统计每周活跃贡献者（按合并 PR 作者统计）。
 * 7. 每日合并 PR 数用字符图（ASCII/Unicode 柱状图）展示。
 * 8. 输出至 reports/<YYYY-MM-DD>.md，开头注明仓库与明确起止日期，所有 Issue/PR 带超链接，无动态周期亦可正常出报。
 * 9. 若有 GITHUB_TOKEN / GH_TOKEN 环境变量则附带 Authorization 请求头；支持分页（per_page=100 最多 3 页）；单次请求失败具备容错并在报告注明。
 * 10. 每个统计项均保留 AVA 生成的 SQL 查询对照注释。
 */

const fs = require('node:fs');
const path = require('node:path');

// 项目根目录与周报输出目录配置
const PROJECT_ROOT = path.resolve(__dirname, '..');
const REPORTS_DIR = path.join(PROJECT_ROOT, 'reports');

/**
 * 解析目标仓库信息
 * 支持格式：
 * 1. antvis/AVA
 * 2. https://github.com/antvis/AVA
 * 3. https://github.com/antvis/AVA.git
 * 4. git@github.com:antvis/AVA.git
 * 若环境变量未提供或格式异常，默认回退至 antvis/AVA
 * 
 * @param {string|undefined} repoEnv - 环境变量中读取的仓库字符串
 * @returns {{ owner: string, repo: string, fullName: string }} 解析后的仓库对象
 */
function parseRepo(repoEnv) {
  const defaultFullName = 'antvis/AVA';
  if (!repoEnv || typeof repoEnv !== 'string' || !repoEnv.trim()) {
    const [dOwner, dRepo] = defaultFullName.split('/');
    return { owner: dOwner, repo: dRepo, fullName: defaultFullName };
  }

  let cleaned = repoEnv.trim();
  // 移除末尾的 .git 以及斜杠
  cleaned = cleaned.replace(/\.git$/i, '').replace(/\/+$/, '');

  // 匹配形如 github.com/owner/repo 或 github.com:owner/repo
  const urlMatch = cleaned.match(/github\.com[/:]([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)/i);
  if (urlMatch) {
    const owner = urlMatch[1];
    const repo = urlMatch[2];
    return { owner, repo, fullName: `${owner}/${repo}` };
  }

  // 匹配形如 owner/repo
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const owner = parts[parts.length - 2];
    const repo = parts[parts.length - 1];
    return { owner, repo, fullName: `${owner}/${repo}` };
  }

  const [dOwner, dRepo] = defaultFullName.split('/');
  return { owner: dOwner, repo: dRepo, fullName: defaultFullName };
}

// 获取认证 Token（兼容 GITHUB_TOKEN 与 GH_TOKEN）
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const API_BASE = 'https://api.github.com';

// 收集在数据拉取过程中发生的单项异常，以便在周报末尾注明
const fetchWarnings = [];

/**
 * 封装 GitHub REST API 的 HTTP 请求
 * 自动配置 User-Agent、Accept 与 Authorization 请求头
 * 若请求失败不会抛出未捕获异常导致程序崩溃，而是记录警告并返回 null
 * 
 * @param {string} endpoint - API 路径（如 /repos/owner/repo/pulls）或完整 URL
 * @param {Record<string, string|number>} params - 查询参数字典
 * @returns {Promise<any|null>} 解析后的 JSON 数据，失败返回 null
 */
async function fetchGitHubApi(endpoint, params = {}) {
  const url = new URL(endpoint.startsWith('http') ? endpoint : `${API_BASE}${endpoint}`);
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null) {
      url.searchParams.set(key, String(val));
    }
  }

  const headers = {
    'User-Agent': 'AVA-Weekly-Report-Bot/1.0 (Node.js/fetch)',
    'Accept': 'application/vnd.github+json',
  };

  if (GITHUB_TOKEN) {
    // 使用 Bearer 认证方案
    headers['Authorization'] = `Bearer ${GITHUB_TOKEN}`;
  }

  try {
    const response = await fetch(url.toString(), { headers });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      const warningMessage = `HTTP ${response.status} ${response.statusText} (${url.pathname}${url.search}): ${errorBody.slice(0, 160)}`;
      console.warn(`[API 请求告警] ${warningMessage}`);
      fetchWarnings.push(warningMessage);
      return null;
    }
    return await response.json();
  } catch (networkError) {
    const warningMessage = `网络请求异常 (${url.pathname}): ${networkError.message}`;
    console.warn(`[网络异常] ${warningMessage}`);
    fetchWarnings.push(warningMessage);
    return null;
  }
}

/**
 * 分页拉取数据助手函数
 * 约束：每页 per_page=100，最多拉取 3 页（最多 300 条），支持提前终止检查
 * 
 * @param {string} endpoint - API 端点
 * @param {Record<string, any>} baseParams - 基础查询参数
 * @param {(item: any) => boolean} [shouldStopEarly] - 判定是否可提前终止分页的回调函数
 * @returns {Promise<any[]>} 拉取到的条目数组
 */
async function fetchWithPagination(endpoint, baseParams = {}, shouldStopEarly = null) {
  const maxPages = 3;
  const perPage = 100;
  const allItems = [];

  for (let page = 1; page <= maxPages; page++) {
    const params = { ...baseParams, per_page: perPage, page };
    const result = await fetchGitHubApi(endpoint, params);
    if (!result) {
      // 单页请求失败，跳过并保留已有数据
      break;
    }

    const pageItems = Array.isArray(result) ? result : (result.items || []);
    if (!pageItems || pageItems.length === 0) {
      break;
    }

    let stop = false;
    for (const item of pageItems) {
      if (shouldStopEarly && shouldStopEarly(item)) {
        stop = true;
        break;
      }
      allItems.push(item);
    }

    // 若判定提前终止，或当前页未达到 100 条说明已到最后一页，跳出分页循环
    if (stop || pageItems.length < perPage) {
      break;
    }
  }

  return allItems;
}

/**
 * 清理并格式化 Markdown 文本，防止标题中的换行符或特殊管道符破坏表格/列表
 * 
 * @param {string} text - 原始文本
 * @returns {string} 格式化后单行文本
 */
function sanitizeMarkdown(text) {
  if (!text) return '';
  return text.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim();
}

/**
 * 主执行函数
 */
async function main() {
  console.log('====================================================');
  console.log('       AVA 开源仓库周报生成器 (Weekly Report)       ');
  console.log('====================================================');

  // 1. 读取并解析仓库信息
  const repoInfo = parseRepo(process.env.REPO);
  console.log(`目标仓库: ${repoInfo.fullName} (Owner: ${repoInfo.owner}, Repo: ${repoInfo.repo})`);
  console.log(`认证状态: ${GITHUB_TOKEN ? '已配置 Token 鉴权' : '未提供 Token（使用匿名配额）'}`);

  // 2. 统计周期与时间窗口计算（过去 7 天滚动窗口）
  const now = new Date();
  const rollingDays = 7;
  const startTime = new Date(now.getTime() - rollingDays * 24 * 60 * 60 * 1000);
  const endTime = now;

  const startDateIso = startTime.toISOString();
  const endDateIso = endTime.toISOString();
  const startDateStr = startDateIso.slice(0, 10);
  const endDateStr = endDateIso.slice(0, 10);

  console.log(`统计周期: ${startDateIso} 至 ${endDateIso} (UTC)`);

  // =========================================================================
  // 3. 统计过去 7 天内合并的 PR
  // -------------------------------------------------------------------------
  // AVA SQL 查询逻辑对照：
  // SELECT id, number, title, html_url, user.login AS author, merged_at
  // FROM pulls
  // WHERE state = 'closed'
  //   AND merged_at IS NOT NULL
  //   AND merged_at >= now() - INTERVAL 7 DAY
  //   AND merged_at <= now()
  // ORDER BY merged_at DESC;
  // =========================================================================
  console.log('正在拉取已关闭的 Pull Requests...');
  const rawClosedPRs = await fetchWithPagination(
    `/repos/${repoInfo.owner}/${repoInfo.repo}/pulls`,
    { state: 'closed', sort: 'updated', direction: 'desc' },
    (pr) => {
      // 若更新时间早于统计起始时间，因按 updated desc 排序，后续 PR 必然更早，提前终止分页
      return pr.updated_at && new Date(pr.updated_at) < startTime;
    }
  );

  // 严格筛选在滚动窗口内合并的 PR
  const mergedPRs = rawClosedPRs.filter((pr) => {
    if (!pr.merged_at) return false;
    const mDate = new Date(pr.merged_at);
    return mDate >= startTime && mDate <= endTime;
  });

  // 按合并时间倒序排序
  mergedPRs.sort((a, b) => new Date(b.merged_at).getTime() - new Date(a.merged_at).getTime());
  console.log(`过去 7 天合并 PR 数: ${mergedPRs.length}`);

  // =========================================================================
  // 4. 统计过去 7 天内新开 / 关闭的 Issue
  // -------------------------------------------------------------------------
  // AVA SQL 查询逻辑对照：
  // -- 本周新开 Issue：
  // SELECT id, number, title, html_url, user.login AS author, created_at
  // FROM issues
  // WHERE pull_request IS NULL
  //   AND created_at >= now() - INTERVAL 7 DAY
  //   AND created_at <= now()
  // ORDER BY created_at DESC;
  //
  // -- 本周关闭 Issue：
  // SELECT id, number, title, html_url, user.login AS author, closed_at
  // FROM issues
  // WHERE pull_request IS NULL
  //   AND closed_at IS NOT NULL
  //   AND closed_at >= now() - INTERVAL 7 DAY
  //   AND closed_at <= now()
  // ORDER BY closed_at DESC;
  // =========================================================================
  console.log('正在拉取近期变动的 Issues...');
  const rawUpdatedIssues = await fetchWithPagination(
    `/repos/${repoInfo.owner}/${repoInfo.repo}/issues`,
    { state: 'all', sort: 'updated', direction: 'desc' },
    (issue) => {
      // 若更新时间早于统计起始时间，提前终止分页
      return issue.updated_at && new Date(issue.updated_at) < startTime;
    }
  );

  // GitHub Issues API 默认包含 Pull Requests，需过滤排除 pull_request 字段
  const pureIssues = rawUpdatedIssues.filter((item) => !item.pull_request);

  // 本周新开 Issue
  const newOpenedIssues = pureIssues.filter((issue) => {
    const cDate = new Date(issue.created_at);
    return cDate >= startTime && cDate <= endTime;
  });
  newOpenedIssues.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  // 本周关闭 Issue
  const closedIssues = pureIssues.filter((issue) => {
    if (!issue.closed_at) return false;
    const clDate = new Date(issue.closed_at);
    return clDate >= startTime && clDate <= endTime;
  });
  closedIssues.sort((a, b) => new Date(b.closed_at).getTime() - new Date(a.closed_at).getTime());

  console.log(`本周新开 Issue 数: ${newOpenedIssues.length}`);
  console.log(`本周关闭 Issue 数: ${closedIssues.length}`);

  // =========================================================================
  // 5. 查询未指派负责人且开放最久的前 5 个 Issue
  // -------------------------------------------------------------------------
  // 对应 GitHub 检索：is:issue is:open no:assignee sort:created-asc
  // AVA SQL 查询逻辑对照：
  // SELECT id, number, title, html_url, created_at,
  //        datediff('day', created_at, now()) AS days_open
  // FROM issues
  // WHERE pull_request IS NULL
  //   AND state = 'open'
  //   AND assignee IS NULL
  // ORDER BY created_at ASC
  // LIMIT 5;
  // =========================================================================
  console.log('正在查询未指派且开放最久的前 5 个 Issue...');
  let oldestUnassignedIssues = [];
  const searchQuery = `repo:${repoInfo.owner}/${repoInfo.repo} is:issue is:open no:assignee`;
  const searchResult = await fetchGitHubApi('/search/issues', {
    q: searchQuery,
    sort: 'created',
    order: 'asc',
    per_page: 5,
  });

  if (searchResult && Array.isArray(searchResult.items)) {
    oldestUnassignedIssues = searchResult.items.slice(0, 5);
  } else {
    // 降级方案：若 Search API 受频控或不可用，回退至 Issues API 筛选 assignee=none
    console.log('[降级处理] Search API 暂不可用，回退至 Issues 接口筛选未指派 Issue...');
    const fallbackIssues = await fetchGitHubApi(`/repos/${repoInfo.owner}/${repoInfo.repo}/issues`, {
      state: 'open',
      sort: 'created',
      direction: 'asc',
      assignee: 'none',
      per_page: 20,
    });
    if (Array.isArray(fallbackIssues)) {
      oldestUnassignedIssues = fallbackIssues.filter((item) => !item.pull_request).slice(0, 5);
    }
  }
  console.log(`获取到开放最久且未指派负责人 Issue: ${oldestUnassignedIssues.length} 个`);

  // =========================================================================
  // 6. 统计每周活跃贡献者（按合并 PR 作者统计）
  // -------------------------------------------------------------------------
  // AVA SQL 查询逻辑对照：
  // SELECT user.login AS contributor,
  //        count(*) AS merged_pr_count
  // FROM pulls
  // WHERE state = 'closed'
  //   AND merged_at IS NOT NULL
  //   AND merged_at >= now() - INTERVAL 7 DAY
  //   AND merged_at <= now()
  // GROUP BY user.login
  // ORDER BY merged_pr_count DESC, contributor ASC;
  // =========================================================================
  const contributorMap = new Map();
  for (const pr of mergedPRs) {
    const login = pr.user ? pr.user.login : 'ghost';
    const profileUrl = pr.user ? pr.user.html_url : `https://github.com/${login}`;
    if (!contributorMap.has(login)) {
      contributorMap.set(login, {
        login,
        profileUrl,
        count: 0,
        prs: [],
      });
    }
    const entry = contributorMap.get(login);
    entry.count += 1;
    entry.prs.push(pr.number);
  }

  const activeContributors = Array.from(contributorMap.values());
  activeContributors.sort((a, b) => b.count - a.count || a.login.localeCompare(b.login));
  console.log(`活跃贡献者数: ${activeContributors.length} 人`);

  // =========================================================================
  // 7. 每天合并 PR 数字符图展示
  // -------------------------------------------------------------------------
  // AVA SQL 查询逻辑对照：
  // SELECT strftime('%Y-%m-%d', merged_at) AS merge_date,
  //        count(*) AS pr_count
  // FROM pulls
  // WHERE state = 'closed'
  //   AND merged_at IS NOT NULL
  //   AND merged_at >= now() - INTERVAL 7 DAY
  //   AND merged_at <= now()
  // GROUP BY merge_date
  // ORDER BY merge_date ASC;
  // =========================================================================
  // 构造统计窗口中包含的所有 UTC 日期序列
  const dailyMergedCounts = {};
  let iterDate = new Date(`${startDateStr}T00:00:00.000Z`);
  const stopDate = new Date(`${endDateStr}T00:00:00.000Z`);

  while (iterDate <= stopDate) {
    const dayKey = iterDate.toISOString().slice(0, 10);
    dailyMergedCounts[dayKey] = 0;
    iterDate.setUTCDate(iterDate.getUTCDate() + 1);
  }

  // 累加每天合并 PR 数量
  for (const pr of mergedPRs) {
    const dayKey = new Date(pr.merged_at).toISOString().slice(0, 10);
    if (dailyMergedCounts[dayKey] !== undefined) {
      dailyMergedCounts[dayKey] += 1;
    } else {
      dailyMergedCounts[dayKey] = 1;
    }
  }

  // 格式化字符柱状图（使用 Unicode 实心方块 █）
  const chartLines = [];
  chartLines.push('日期 (UTC)     合并数  字符柱状图');
  chartLines.push('-------------------------------------------');
  for (const [day, count] of Object.entries(dailyMergedCounts)) {
    const bar = count > 0 ? '█'.repeat(count) : '-';
    const dayPadded = day.padEnd(14, ' ');
    const countPadded = String(count).padStart(4, ' ');
    chartLines.push(`${dayPadded} ${countPadded}  ${bar}`);
  }
  const characterChart = chartLines.join('\n');

  // =========================================================================
  // 8. 组织 Markdown 报告正文
  // =========================================================================
  const repoUrl = `https://github.com/${repoInfo.fullName}`;
  const reportDateStr = endDateStr; // 报告生成日期命名，形如 reports/2026-11-30.md
  const reportCreatedUtc = now.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

  const markdownParts = [];

  // 头部标题与统计周期说明
  markdownParts.push(`# 开源仓库周报 - ${repoInfo.fullName}\n`);
  markdownParts.push(`> 本报告由 GitHub Actions 周报生成器自动产出，数据基于 GitHub REST API 公开指标。\n`);
  markdownParts.push(`- **统计仓库**：[${repoInfo.fullName}](${repoUrl})`);
  markdownParts.push(`- **统计周期**：\`${startDateStr}\` 至 \`${endDateStr}\`（过去 7 天滚动窗口，起止：\`${startDateIso}\` ~ \`${endDateIso}\`）`);
  markdownParts.push(`- **生成时间**：\`${reportCreatedUtc}\`\n`);
  markdownParts.push(`---\n`);

  // 核心数据概览表
  markdownParts.push(`## 📊 本周动态概览\n`);
  markdownParts.push(`| 指标分类 | 统计数量 | 说明 |`);
  markdownParts.push(`| :--- | :--- | :--- |`);
  markdownParts.push(`| 🔀 合并 Pull Requests | **${mergedPRs.length}** 个 | 过去 7 天内成功合并的代码变更 |`);
  markdownParts.push(`| 📝 新开 Issue | **${newOpenedIssues.length}** 个 | 过去 7 天内新提交的议题/需求 |`);
  markdownParts.push(`| 🔒 关闭 Issue | **${closedIssues.length}** 个 | 过去 7 天内已解决或关闭的议题 |`);
  markdownParts.push(`| 👥 活跃贡献者 | **${activeContributors.length}** 人 | 过去 7 天内有 PR 合并的贡献者 |`);
  markdownParts.push(`| ⏳ 未指派开放 Issue | **${oldestUnassignedIssues.length}** 个 | 至今无负责人且开放时间最长（前 5 项） |\n`);
  markdownParts.push(`---\n`);

  // 1. 过去 7 天合并的 PR
  markdownParts.push(`## 🔀 过去 7 天合并的 PR（${mergedPRs.length}）\n`);
  if (mergedPRs.length === 0) {
    markdownParts.push(`> 过去 7 天滚动窗口内暂无合并的 Pull Request。\n`);
  } else {
    for (const pr of mergedPRs) {
      const prTitle = sanitizeMarkdown(pr.title);
      const author = pr.user ? `[@${pr.user.login}](${pr.user.html_url})` : 'ghost';
      const mergedAtStr = new Date(pr.merged_at).toISOString().slice(0, 10);
      markdownParts.push(`- [#${pr.number}](${pr.html_url}) - ${prTitle} (${author} 于 ${mergedAtStr} 合并)`);
    }
    markdownParts.push('');
  }
  markdownParts.push(`---\n`);

  // 2. 每日合并 PR 数字符图
  markdownParts.push(`## 📈 每日合并 PR 趋势（字符图）\n`);
  markdownParts.push('```text');
  markdownParts.push(characterChart);
  markdownParts.push('```\n');
  markdownParts.push(`---\n`);

  // 3. 每周活跃贡献者
  markdownParts.push(`## 👥 每周活跃贡献者（${activeContributors.length}）\n`);
  if (activeContributors.length === 0) {
    markdownParts.push(`> 本统计周期内暂无合并 PR 的活跃贡献者。\n`);
  } else {
    for (const c of activeContributors) {
      const prLinks = c.prs.map((num) => `[#${num}](https://github.com/${repoInfo.fullName}/pull/${num})`).join(', ');
      markdownParts.push(`- [@${c.login}](${c.profileUrl}) - 合并 **${c.count}** 个 PR（涉及：${prLinks}）`);
    }
    markdownParts.push('');
  }
  markdownParts.push(`---\n`);

  // 4. 本周新开 Issue
  markdownParts.push(`## 📝 本周新开 Issue（${newOpenedIssues.length}）\n`);
  if (newOpenedIssues.length === 0) {
    markdownParts.push(`> 过去 7 天滚动窗口内无新开 Issue。\n`);
  } else {
    for (const issue of newOpenedIssues) {
      const issueTitle = sanitizeMarkdown(issue.title);
      const author = issue.user ? `[@${issue.user.login}](${issue.user.html_url})` : 'ghost';
      const createdDate = new Date(issue.created_at).toISOString().slice(0, 10);
      markdownParts.push(`- [#${issue.number}](${issue.html_url}) - ${issueTitle} (${author} 于 ${createdDate} 创建)`);
    }
    markdownParts.push('');
  }
  markdownParts.push(`---\n`);

  // 5. 本周关闭 Issue
  markdownParts.push(`## 🔒 本周关闭 Issue（${closedIssues.length}）\n`);
  if (closedIssues.length === 0) {
    markdownParts.push(`> 过去 7 天滚动窗口内无关闭的 Issue。\n`);
  } else {
    for (const issue of closedIssues) {
      const issueTitle = sanitizeMarkdown(issue.title);
      const author = issue.user ? `[@${issue.user.login}](${issue.user.html_url})` : 'ghost';
      const closedDate = new Date(issue.closed_at).toISOString().slice(0, 10);
      markdownParts.push(`- [#${issue.number}](${issue.html_url}) - ${issueTitle} (${author} 创建，于 ${closedDate} 关闭)`);
    }
    markdownParts.push('');
  }
  markdownParts.push(`---\n`);

  // 6. 至今未指派负责人且开放最久的前 5 个 Issue
  markdownParts.push(`## ⏳ 至今未指派负责人且开放最久的 Issue（前 5 项）\n`);
  markdownParts.push(`> 检索条件：\`is:issue is:open no:assignee sort:created-asc\`\n`);
  if (oldestUnassignedIssues.length === 0) {
    markdownParts.push(`> 当前仓库无未指派负责人的开放 Issue。\n`);
  } else {
    oldestUnassignedIssues.forEach((issue, index) => {
      const issueTitle = sanitizeMarkdown(issue.title);
      const createdDate = new Date(issue.created_at).toISOString().slice(0, 10);
      const daysOpen = Math.floor((now.getTime() - new Date(issue.created_at).getTime()) / (24 * 60 * 60 * 1000));
      markdownParts.push(`${index + 1}. [#${issue.number}](${issue.html_url}) - ${issueTitle} (创建于 \`${createdDate}\`，已开放 **${daysOpen}** 天)`);
    });
    markdownParts.push('');
  }
  markdownParts.push(`---\n`);

  // 7. API 请求状态与容错说明
  markdownParts.push(`## ℹ️ 抓取说明与审计对照\n`);
  markdownParts.push(`- **数据来源**：GitHub REST API (\`api.github.com\`)`);
  markdownParts.push(`- **分页策略**：单次拉取每页 100 条（\`per_page=100\`），最多检索 3 页（上限 300 条），满足防限流与完整性要求。`);
  markdownParts.push(`- **核对标准**：所有统计项在 \`scripts/generate-report.js\` 源码中均配有对应的 AVA / DuckDB SQL 语法实现，方便离线核验。`);

  if (fetchWarnings.length > 0) {
    markdownParts.push(`\n### ⚠️ 数据抓取告警\n`);
    markdownParts.push(`执行过程中检测到以下接口异常，已启用优雅降级跳过，部分统计项可能基于已有可用数据聚合：`);
    for (const warn of fetchWarnings) {
      markdownParts.push(`- \`${warn}\``);
    }
  } else {
    markdownParts.push(`- **接口状态**：本次统计所有 API 接口均成功响应（HTTP 200）。`);
  }
  markdownParts.push('');

  // 9. 写入报告文件
  if (!fs.existsSync(REPORTS_DIR)) {
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
  }

  const reportFileName = `${reportDateStr}.md`;
  const reportFilePath = path.join(REPORTS_DIR, reportFileName);
  const reportContent = markdownParts.join('\n');

  fs.writeFileSync(reportFilePath, reportContent, 'utf-8');
  console.log(`[完成] 周报已成功生成并写入: ${reportFilePath}`);
  console.log('====================================================');
}

// 启动执行脚本并捕获未捕获异常
main().catch((err) => {
  console.error('[致命错误] 周报生成脚本执行中断:', err);
  process.exit(1);
});
