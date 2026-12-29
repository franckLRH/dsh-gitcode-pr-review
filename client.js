/*
 * Client half of the GitCode PR review plugin.
 *
 * A global sidebar entry ("PR 检视" / "PR review") and its page in the keyed
 * `main` slot. The page talks to the Host half over the same-origin routes
 * under /gitcode-pr-review.
 */
window.__ModuleLoader__.load({
  id: 'dsh-gitcode-pr-review',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useRef } = React

    const NS = 'gitcode-pr-review'
    const PANEL_ID = 'gitcode-pr-review'
    const API_PREFIX = '/gitcode-pr-review'
    const MAX_BATCH = 100
    // Filter chips are multi-select. Tags in one group are alternatives; groups
    // are combined, so "未合入 + 已检视" narrows to open pull requests that
    // already have a review, while "已读 + 未读" means either read state.
    const PR_TAG_GROUPS = [
      { key: 'state', tags: ['open', 'merged', 'closed'] },
      { key: 'review', tags: ['reviewed', 'unreviewed'] },
      { key: 'read', tags: ['read', 'unread'] },
      { key: 'flag', tags: ['high', 'stale'] },
      { key: 'lgtm', tags: ['lgtm'] },
    ]
    const SORT_VALUES = [
      'open-first',
      'updated-desc',
      'updated-asc',
      'created-desc',
      'created-asc',
      'number-desc',
      'number-asc',
      'lines-desc',
      'findings-desc',
    ]

    const EN = {
      'panel.label': 'PR review',
      'page.title': 'GitCode PR review',
      'page.repo': 'Repository',
      'page.repoHint': 'Switch repository here. Manage the list in Settings (top right).',
      'page.refresh': 'Refresh',
      'page.loading': 'Loading…',
      'page.tokenMissingTitle': 'GitCode token not found',
      'page.tokenMissingBody': 'Open Settings and paste a GitCode access token (it needs PR read and comment write). The token is stored on the host and is never sent back to this page.',
      'page.noModelTitle': 'No model available',
      'page.errorTitle': 'Could not load the plugin',
      'page.retry': 'Retry',
      'page.model': 'Model: {model}',
      'page.tokenSource': 'Token: {source}',
      'page.modelPlugin': 'plugin config',
      'page.modelDefault': 'DSH default',
      'page.modelPreference': 'chosen here',
      'page.contextWindow': 'context {n}',
      'overview.toggle': 'Hide overview',
      'overview.toggleShow': 'Show overview',
      'overview.hero.label': 'pull requests reviewed',
      'overview.hero.sub': '{count} lines in {files} files across {repos} repositories',
      'overview.findings': 'Findings',
      'overview.findings.sub': 'per PR {value}',
      'overview.published': 'Published',
      'overview.published.sub': '{rate}% of findings',
      'overview.high': 'High severity',
      'overview.high.sub': '{rate}% of findings',
      'overview.duration': 'Total review time',
      'overview.duration.sub': 'avg {value} per PR',
      'overview.failures': 'Failed reviews',
      'overview.severity': 'Severity mix',
      'overview.severity.sub': '{count} findings',
      'overview.categories': 'Most frequent categories',
      'overview.categories.sub': '{count} categories shown',
      'overview.throughput': 'Reviews by hour',
      'overview.throughput.sub': '{count} reviews · {rate}% clean PRs · {value} per 1,000 lines',
      'overview.activity': 'Recent reviews',
      'overview.empty': 'Review a pull request to see results here.',
      'overview.emptyBody': 'Pick a repository, select pull requests on the left and run a review. Findings, categories and throughput will appear in this overview.',
      'overview.none': 'No findings yet',
      'overview.cleanPrs': 'clean PRs',
      'pane.prs': 'Pull requests',
      'pane.findings': 'Findings',
      'pane.findings.sub': '{count} of {total}',
      'pane.detail': 'Finding detail',
      'pane.summary': 'Summary',
      'pane.all': 'All',
      'pane.filter.published': 'Published',
      'pane.filter.draft': 'Draft',
      'pane.filter.high': 'P0 / P1',
      'pane.filter.rejected': 'Rejected',
      'pane.detail.placeholder': 'Select a finding to read it here',
      'splitter.list': 'Resize the pull request list',
      'splitter.findings': 'Resize the findings list',
      'splitter.hint': 'Drag to resize. Double-click to restore the default width.',
      'pane.detail.placeholderBody': 'Each finding shows its anchor code, the problem and the suggestion. Challenge it or publish it as an inline comment.',
      'prs.status.title': 'Review status',
      'prs.filter.open': 'Open',
      'prs.filter.merged': 'Merged',
      'prs.filter.closed': 'Closed',
      'prs.filter.read': 'Read',
      'prs.filter.unread': 'Unread',
      'prs.group.state': 'Merge state',
      'prs.group.review': 'Review state',
      'prs.group.read': 'Read state',
      'prs.group.flag': 'Flags',
      'prs.filterHint': 'Select more than one tag to narrow the list: tags in the same group match any, and groups combine. With nothing selected, every pull request is shown.',
      'prs.createdLabel': 'created',
      'prs.read': 'Read',
      'prs.unread': 'Unread',
      'prs.markRead': 'Mark read',
      'prs.markUnread': 'Mark unread',
      'prs.savingRead': 'Saving…',
      'prs.markedRead': 'Marked {count} pull request(s) as read.',
      'prs.markedUnread': 'Marked {count} pull request(s) as unread.',
      'prs.nonOpenExcluded': 'Merged or closed pull requests in the selection are not reviewed.',
      'prs.selectTip': 'Select for review or for marking read.',
      'row.merged': 'Merged',
      'row.closed': 'Closed',
      'row.mergedTip': 'This pull request is merged. Its findings are kept for reference and can no longer be published.',
      'row.closedTip': 'This pull request is closed.',
      'row.staleTip': 'The pull request has new commits since this review, so the findings point at an older commit. Re-review before publishing.',
      'detail.merged': 'This pull request is merged. Findings are kept for reference and can no longer be published.',
      'finding.merged': 'PR merged',
      'finding.withdrawn': 'The comment was deleted again because the pull request was merged.',
      'finding.withdrawFailed': 'The pull request was merged right after publishing, and GitCode did not delete the comment (note {id}). Delete it on the pull request page.',
      'publish.withdrawnDeleted': 'The pull request was merged right after publishing; the comment was deleted again.',
      'publish.withdrawnFailed': 'The pull request was merged right after publishing. GitCode did not delete the comment (note {id}); please delete it on the pull request page.',
      'overview.activityHint': 'opens that review',
      'overview.activityCount': '{count} findings',
      'settings.title': 'Settings',
      'settings.close': 'Close',
      'settings.repos': 'Repositories',
      'settings.reposEmpty': 'No repository yet.',
      'settings.repoPlaceholder': 'owner/repo',
      'settings.repoInvalid': 'A repository must look like owner/repo.',
      'settings.add': 'Add',
      'settings.remove': 'Remove',
      'settings.saveRepos': 'Save repositories',
      'settings.saving': 'Saving…',
      'settings.saved': 'Saved. The plugin reloaded; reviews in progress were stopped.',
      'settings.reposHint': 'The list is saved in the plugin configuration of this DSH profile. Saving reloads the plugin, which stops reviews in progress.',
      'settings.reposReadonly': 'This DSH cannot save plugin configuration from the page. Edit the gitcode-pr-review row in the profile patch instead.',
      'settings.token': 'GitCode access token',
      'settings.tokenSet': 'Configured (source: {source}{masked}).',
      'settings.tokenMissing': 'Not configured.',
      'settings.tokenUnmanaged': 'This DSH has no credential store, so export GITCODE_TOKEN in your shell profile instead.',
      'settings.tokenReadonly': 'The current source cannot be changed from here; edit it where it is defined.',
      'settings.tokenPlaceholder': 'Paste the access token',
      'settings.saveToken': 'Save token',
      'settings.clearToken': 'Clear',
      'settings.tokenSaved': 'Token saved.',
      'settings.tokenCleared': 'Token cleared.',
      'settings.tokenHint': 'The token is kept in the DSH credential store on the host and is never shown here again.',
      'settings.skills': 'Review skill library',
      'settings.skillsHint': 'Skills are stored in the plugin data directory; adding a folder copies it here: {dir}',
      'settings.skillsEmpty': 'No review skill yet.',
      'settings.importSkill': 'Choose folder and add skill',
      'settings.importing': 'Choosing folder…',
      'settings.importCancelled': 'No folder was chosen.',
      'settings.imported': 'Imported skill: {names}',
      'settings.skillRemoved': 'Removed skill {name}.',
      'settings.skillsHowto': 'Pick a folder containing SKILL.md, or a parent folder whose children are skill folders. The folder is copied into the plugin directory; re-import to update a skill.',
      'settings.activeCapability': 'Active skill: {name}',
      'settings.capabilityFallback': 'Fallback: {reason}',
      'settings.capabilityHint': 'Switch the active skill from the "Rules" selector at the top of the PR review page; the choice is saved for this profile.',
      'settings.capabilityBuiltin': 'built-in rules (legacy)',
      'settings.skillLibraryError': 'Could not read the skill library: {message}',
      'skill.trigger': 'Rules',
      'skill.select': 'Review skill',
      'skill.hint': 'Choose which skill the next review uses.',
      'skill.none': 'No skill',
      'skill.noneHint': 'Add a skill in Settings first.',
      'skill.switched': 'Review skill: {name}',
      'skill.saveError': 'Could not switch the skill: {message}',
      'page.noSkillTitle': 'No review skill available',
      'page.noSkillBody': 'Add a skill folder in Settings before starting a review. {reason}',
      'prs.dateFilter': 'Date range',
      'prs.noOpenSelection': 'Select at least one pull request that is not merged.',
      'prs.mergedNote': 'Merged pull requests are listed for reference (the 200 most recent); they can be marked read, but not reviewed or commented on.',
      'prs.preset2': 'Last 2 days',
      'prs.presetToday': 'Today',
      'prs.preset7': 'Last 7 days',
      'prs.preset30': 'Last 30 days',
      'prs.noMatchStatus': 'No pull requests match this status filter.',
      'findings.noMatch': 'No findings match this filter.',
      'prs.untitled': '(untitled)',
      'row.clean': 'Clean',
      'detail.staleShort': 'reviewed {sha}',
      'finding.flag.published': 'Published',
      'finding.flag.draft': 'Draft',
      'finding.flag.unknown': 'Unknown',
      'finding.flag.stale': 'Outdated',
      'finding.flag.rejected': 'Rejected',
      'prs.filter.reviewed': 'Reviewed',
      'prs.filter.unreviewed': 'Not reviewed',
      'prs.filter.high': 'Has P0 / P1',
      'prs.filter.stale': 'Outdated',
      'prs.search': 'Search pull requests',
      'prs.searchPlaceholder': 'PR number, title, author, branch',
      'prs.sort': 'Sort',
      'prs.sort.open-first': 'Open first',
      'prs.sort.updated-desc': 'Recently updated',
      'prs.sort.updated-asc': 'Least recently updated',
      'prs.sort.created-desc': 'Newest created',
      'prs.sort.created-asc': 'Oldest created',
      'prs.sort.number-desc': 'PR number, high to low',
      'prs.sort.number-asc': 'PR number, low to high',
      'prs.sort.lines-desc': 'Most changed lines',
      'prs.sort.findings-desc': 'Most findings',
      'prs.dateField': 'Time field',
      'prs.field.updated': 'Updated time',
      'prs.field.created': 'Created time',
      'prs.from': 'From date',
      'prs.to': 'To date',
      'prs.clearFilters': 'Clear filters',
      'prs.showing': 'Showing {shown} of {total}',
      'prs.noMatch': 'No pull requests match the current filters.',
      'model.trigger': 'Model',
      'model.select': 'Select model',
      'model.follow': 'Follow the DSH default model',
      'model.followCaption': 'Currently {model}',
      'model.searchPlaceholder': 'Search models',
      'model.loading': 'Loading models…',
      'model.empty': 'No models available.',
      'model.noMatch': 'No models match the search.',
      'model.error': 'Could not load models: {message}',
      'model.retry': 'Retry',
      'model.back': 'Back',
      'model.effortTitle': 'Reasoning effort',
      'model.effortDefault': 'Default',
      'model.effortDefaultCaption': 'The model decides',
      'model.saveError': 'Could not save the model: {message}',
      'model.pluginCaption': 'Set by the plugin config',
      'model.unavailable': 'not in the catalog',
      'prs.empty': 'This repository has no open pull requests.',
      'prs.selectAll': 'Select all',
      'prs.selected': '{count} selected',
      'prs.reviewSelected': 'Review selected ({count})',
      'prs.reviewing': 'Reviewing…',
      'prs.noSelection': 'Select at least one pull request first.',
      'prs.started': 'Started reviewing {count} pull request(s).',
      'prs.startedSkipped': 'Started {started}; skipped {skipped} (already running, being published or questioned, or reviewed for this commit).',
      'prs.batchCapped': 'Only the first {max} of {total} unmerged pull requests were sent; the rest stay selected for the next click.',
      'prs.clearSelection': 'Clear',
      'prs.jobsTitle': 'Review progress',
      'prs.jobRow': '#{number} {stage}',
      'prs.errorTitle': 'Could not read pull requests',
      'row.reviewed': '{count} findings',
      'row.published': '{count} published',
      'row.rejected': '{count} rejected',
      'row.stale': 'Outdated',
      'row.notReviewed': 'Not reviewed',
      'row.running': 'Reviewing…',
      'row.queued': 'Queued',
      'row.error': 'Review failed',
      'row.skipped': 'Skipped',
      'detail.loading': 'Loading review…',
      'detail.noReview': 'No review exists for this pull request yet. Select it and run a review, or use “Review this PR”.',
      'detail.reviewThis': 'Review this PR',
      'detail.reReview': 'Re-review this PR',
      'detail.open': 'Open on GitCode',
      'detail.stale': 'The PR head has moved since this review. Findings may no longer apply; re-review before publishing.',
      'detail.reviewedAt': 'Reviewed {time}',
      'detail.head': 'PR head {sha}',
      'detail.model': 'Model {model}',
      'detail.capability': 'Rules {name}',
      'detail.runningStage': 'Reviewing: {stage}',
      'detail.reviewFailedTitle': 'Review failed',
      'detail.reReviewConfirm': 'Re-reviewing replaces the current local review record and clears its follow-up questions and published markers. Comments already published on GitCode are unaffected.',
      'detail.reReviewConfirmAction': 'Re-review',
      'detail.cancel': 'Cancel',
      'detail.errorTitle': 'Could not load the review',
      'verified.title': 'Checked',
      'warnings.title': 'Dropped / warnings',
      'review.omittedWarning': 'The review context was incomplete; issues in omitted or truncated files may be missing.',
      'review.omittedTitle': 'Context omitted / truncated ({count})',
      'review.batchTitle': 'Batch coverage ({count} batches)',
      'review.batchLine': 'Batch {index}: {files} files, {reviewed} reviewed{scale}',
      'review.batchScale': ' (context reduced to {percent}%)',
      'review.batchFailed': 'Batch {index} failed: {message}',
      'detail.batches': 'Batched review: {count} batches',
      'review.coverage': 'Only {reviewed} of {total} files had their diff reviewed; the other files are outside this review.',
      'findings.empty': 'No new issues were found in this PR.',
      'finding.description': 'Problem',
      'finding.suggestion': 'Suggestion',
      'finding.question': 'Challenge',
      'finding.reject': 'Reject',
      'finding.restore': 'Restore',
      'finding.rejectTitle': 'Reject this finding: it will not be published, and the case is saved as a false-positive example for future reviews.',
      'finding.rejectReasonLabel': 'Why is it wrong? (optional, saved as a false-positive case)',
      'finding.rejectPlaceholder': 'e.g. the trigger path does not exist; it needs data missing from this PR; the base already behaved this way; it is only a suggestion.',
      'finding.rejectConfirm': 'Reject finding',
      'finding.rejectCancel': 'Cancel',
      'finding.rejecting': 'Saving…',
      'finding.rejectError': 'Could not reject the finding',
      'finding.rejected': 'Rejected',
      'finding.rejectedNote': 'Rejected — not published, and saved as a false-positive case.',
      'finding.rejectedReason': 'Reason: {reason}',
      'finding.rejectedPublishTip': 'Rejected findings cannot be published. Restore first.',
      'finding.threadTitle': 'Challenge thread',
      'finding.threadTurn': 'Turn {index}',
      'finding.followUpPlaceholder': 'Continue the thread — ask a follow-up…',
      'finding.followUpSend': 'Send follow-up',
      'finding.followUpHint': 'Ctrl/Cmd+Enter to send; the assistant sees the whole thread.',
      'finding.publish': 'Publish inline comment',
      'finding.published': 'Published · note {id}',
      'finding.publishedNoId': 'Published as an inline comment',
      'finding.publishedBody': 'Published text',
      'finding.unknown': 'Submission outcome unknown. Check the PR page, then try again later.',
      'finding.retryPublish': 'Retry / check submission',
      'finding.stalePublish': 'Re-review before publishing',
      'finding.reviewRunning': 'Review in progress',
      'finding.snippet': 'Anchor code',
      'finding.askPlaceholder': 'Ask a follow-up or challenge this finding…',
      'finding.send': 'Send',
      'finding.sending': 'Thinking…',
      'finding.cancel': 'Cancel',
      'finding.sendHint': 'Ctrl/Cmd+Enter to send',
      'finding.answer': 'Answer',
      'finding.asked': 'Question',
      'finding.askError': 'Could not ask the follow-up',
      'prs.group.lgtm': 'LGTM',
      'prs.filter.lgtm': 'LGTM sent',
      'prs.lgtmDone': 'LGTM sent ({count})',
      'prs.lgtmDoneTip': 'Every selected open pull request already has your /lgtm comment.',
      'detail.lgtmDone': 'LGTM sent ✓',
      'detail.lgtmDoneTip': 'Your account already commented /lgtm on this pull request.',
      'command.label': 'Natural-language command',
      'command.placeholder': 'Type a command: “RecSDK, review 3456 and 438” or “RecSDK 3456 approve”',
      'command.run': 'Run',
      'command.running': 'Parsing…',
      'command.empty': 'Type a command first.',
      'prs.lgtm': 'Approve /lgtm ({count})',
      'detail.lgtm': 'Approve /lgtm',
      'prs.lgtmTip': 'Post a “/lgtm” comment on the selected open pull requests.',
      'row.lgtm': 'LGTM sent',
      'lgtm.title': 'Approve with /lgtm',
      'lgtm.target': '{repo} · {numbers}',
      'lgtm.hint': 'This posts a public “/lgtm” comment on GitCode for each pull request below. The repository bot decides how approval is recorded; the plugin does not merge pull requests.',
      'lgtm.alreadyHint': 'If your account already commented “/lgtm” on a pull request, it is skipped so clicking again does not post duplicates.',
      'lgtm.confirm': 'Post /lgtm',
      'lgtm.submitting': 'Posting…',
      'lgtm.cancel': 'Cancel',
      'lgtm.close': 'Close',
      'lgtm.done': 'Done',
      'lgtm.error': 'Could not post /lgtm: {message}',
      'lgtm.noOpen': 'No open pull request selected.',
      'lgtm.mergedTip': 'Merged or closed pull requests cannot be approved.',
      'lgtm.summary': 'Posted {posted}; already present {already}; skipped {skipped}; failed {failed}.',
      'lgtm.result.posted': 'Posted /lgtm',
      'lgtm.result.already': 'Already commented /lgtm (not posted again)',
      'lgtm.result.skipped': 'Skipped: {reason}',
      'lgtm.result.error': 'Failed: {message}',
      'modal.title': 'Publish inline comment',
      'modal.target': 'Target: {path}:{line}',
      'modal.hint': 'This is published immediately as a GitCode inline diff comment. Inline comments cannot be reliably deleted or edited afterwards, so check the text before confirming.',
      'modal.plainHint': 'Plain text format: first line 【category】title, then 问题描述：… and 建议：… separated by blank lines.',
      'modal.confirm': 'Confirm and publish',
      'modal.submitting': 'Publishing…',
      'modal.close': 'Cancel',
      'modal.errorsTitle': 'Format check failed',
      'modal.duplicateTitle': 'Existing comments at this anchor',
      'modal.duplicateBody': 'Another inline comment already exists at the same file and line. If this is not a duplicate, you can submit anyway.',
      'modal.duplicateForce': 'Submit anyway',
      'modal.unknownTitle': 'Submission outcome unknown',
      'modal.unknownBody': 'The request may have reached GitCode. Check the PR page for the comment, then refresh and try again.',
      'modal.staleTitle': 'The PR changed',
      'modal.alreadyPublishedTitle': 'Already published',
      'modal.reload': 'Refresh review result',
      'modal.errorPrefix': 'Publish failed',
    }

    const ZH = {
      'panel.label': 'PR 检视',
      'page.title': 'GitCode PR 检视',
      'page.repo': '仓库',
      'page.repoHint': '在这里切换仓库；仓库清单可在右上角「设置」里管理。',
      'page.refresh': '刷新',
      'page.loading': '加载中…',
      'page.tokenMissingTitle': '未找到 GitCode 令牌',
      'page.tokenMissingBody': '点右上角「设置」填入 GitCode 访问令牌（需要 PR 读取和评论写入权限）。令牌只保存在主机端，不会回传到页面。',
      'page.noModelTitle': '没有可用模型',
      'page.errorTitle': '插件加载失败',
      'page.retry': '重试',
      'page.model': '模型：{model}',
      'page.tokenSource': '令牌：{source}',
      'page.modelPlugin': '插件配置',
      'page.modelDefault': 'DSH 默认',
      'page.modelPreference': '页面选择',
      'page.contextWindow': '上下文 {n}',
      'overview.toggle': '收起总览',
      'overview.toggleShow': '展开总览',
      'overview.hero.label': '已检视 PR',
      'overview.hero.sub': '覆盖 {repos} 个仓库、{files} 个文件、{count} 行代码',
      'overview.findings': '检视意见',
      'overview.findings.sub': '平均每个 PR {value} 条',
      'overview.published': '已提交',
      'overview.published.sub': '占意见的 {rate}%',
      'overview.high': '高危意见',
      'overview.high.sub': 'P0 / P1，占意见的 {rate}%',
      'overview.duration': '检视总耗时',
      'overview.duration.sub': '平均每个 PR {value}',
      'overview.failures': '检视失败',
      'overview.severity': '严重级别分布',
      'overview.severity.sub': '共 {count} 条意见',
      'overview.categories': '高频问题分类',
      'overview.categories.sub': '显示 {count} 类',
      'overview.throughput': '检视时段分布',
      'overview.throughput.sub': '{count} 次 · {rate}% 的 PR 无高危问题 · 每千行 {value} 条意见',
      'overview.activity': '最近检视',
      'overview.empty': '还没有检视结果',
      'overview.emptyBody': '在左侧选择仓库和 PR 并发起检视，意见数、问题分类和检视时段会汇总在这里。',
      'overview.none': '暂无意见',
      'overview.cleanPrs': '无高危意见的 PR',
      'pane.prs': 'PR 列表',
      'pane.findings': '检视意见',
      'pane.findings.sub': '显示 {count} / {total}',
      'pane.detail': '意见详情',
      'pane.summary': '结论',
      'pane.all': '全部',
      'pane.filter.published': '已提交',
      'pane.filter.draft': '草稿',
      'pane.filter.high': 'P0 / P1',
      'pane.filter.rejected': '已驳回',
      'pane.detail.placeholder': '选择一条意见查看详情',
      'splitter.list': '调整 PR 列表宽度',
      'splitter.findings': '调整检视意见列表宽度',
      'splitter.hint': '拖动调整宽度，双击恢复默认宽度。',
      'pane.detail.placeholderBody': '详情里会显示锚点代码、问题描述和建议，可以在这里质疑或提交为行内评论。',
      'prs.status.title': '检视状态',
      'prs.filter.open': '未合入',
      'prs.filter.merged': '已合入',
      'prs.filter.closed': '已关闭',
      'prs.filter.read': '已读',
      'prs.filter.unread': '未读',
      'prs.group.state': '合并状态',
      'prs.group.review': '检视状态',
      'prs.group.read': '阅读状态',
      'prs.group.flag': '问题标记',
      'prs.filterHint': '可以多选标签：同一组内满足任一条件，不同组之间同时满足；全部不选表示不筛选。',
      'prs.createdLabel': '创建于',
      'prs.read': '已读',
      'prs.unread': '未读',
      'prs.markRead': '标记已读',
      'prs.markUnread': '标记未读',
      'prs.savingRead': '保存中…',
      'prs.markedRead': '已将 {count} 个 PR 标记为已读。',
      'prs.markedUnread': '已将 {count} 个 PR 标记为未读。',
      'prs.nonOpenExcluded': '已选中的已合入 / 已关闭 PR 不会被检视。',
      'prs.selectTip': '勾选后可检视或标记已读。',
      'row.merged': '已合入',
      'row.closed': '已关闭',
      'row.mergedTip': '这个 PR 已合入：检视意见只保留查看，不能再提交。',
      'row.closedTip': '这个 PR 已关闭。',
      'row.staleTip': '这次检视之后 PR 又有了新提交，当前意见对应的是旧提交；重新检视后才能提交。',
      'detail.merged': 'PR 已合入：检视意见只保留查看，不能再提交。',
      'finding.merged': 'PR 已合入',
      'finding.withdrawn': 'PR 已合入，刚才提交的评论已删除。',
      'finding.withdrawFailed': '提交后 PR 已合入，GitCode 没有删掉这条评论（note {id}），请到 PR 页面手动删除。',
      'publish.withdrawnDeleted': '提交后 PR 已合入，刚才的评论已删除。',
      'publish.withdrawnFailed': '提交后 PR 已合入，GitCode 没有删掉刚才的评论（note {id}），请到 PR 页面手动删除。',
      'overview.activityHint': '点击打开对应 PR 的意见',
      'overview.activityCount': '{count} 条意见',
      'settings.title': '设置',
      'settings.close': '关闭',
      'settings.repos': '仓库',
      'settings.reposEmpty': '还没有仓库。',
      'settings.repoPlaceholder': 'owner/repo',
      'settings.repoInvalid': '仓库格式必须是 owner/repo。',
      'settings.add': '添加',
      'settings.remove': '移除',
      'settings.saveRepos': '保存仓库',
      'settings.saving': '保存中…',
      'settings.saved': '已保存，插件已重新加载；进行中的检视已中断。',
      'settings.reposHint': '仓库清单保存在当前 DSH profile 的插件配置里。保存后插件会重新加载，进行中的检视会中断。',
      'settings.reposReadonly': '当前 DSH 不支持在页面保存插件配置，请直接编辑 profile 补丁里的 gitcode-pr-review 行。',
      'settings.token': 'GitCode 访问令牌',
      'settings.tokenSet': '已配置（来源：{source}{masked}）。',
      'settings.tokenMissing': '未配置。',
      'settings.tokenUnmanaged': '当前 DSH 没有凭据存储，请在 shell 配置里导出 GITCODE_TOKEN。',
      'settings.tokenReadonly': '当前来源不能在这里修改，请到它定义的地方改。',
      'settings.tokenPlaceholder': '粘贴访问令牌',
      'settings.saveToken': '保存令牌',
      'settings.clearToken': '清除',
      'settings.tokenSaved': '令牌已保存。',
      'settings.tokenCleared': '令牌已清除。',
      'settings.tokenHint': '令牌保存在主机端的 DSH 凭据存储里，保存后不会在页面上再次显示。',
      'settings.skills': '检视 Skill 库',
      'settings.skillsHint': 'Skill 保存在插件数据目录；选择文件夹后会复制到这里：{dir}',
      'settings.skillsEmpty': '还没有检视 Skill。',
      'settings.importSkill': '选择文件夹添加 Skill',
      'settings.importing': '选择文件夹中…',
      'settings.importCancelled': '没有选择文件夹。',
      'settings.imported': '已导入 Skill：{names}',
      'settings.skillRemoved': '已移除 Skill {name}。',
      'settings.skillsHowto': '选择包含 SKILL.md 的文件夹，或包含多个 Skill 子目录的父目录。文件夹会复制到插件数据目录；更新 Skill 后重新导入即可。',
      'settings.activeCapability': '当前生效 Skill：{name}',
      'settings.capabilityFallback': '回退：{reason}',
      'settings.capabilityHint': '在 PR 检视页面顶部的「规则」选择器里切换当前 Skill；选择会自动保存到本配置。',
      'settings.capabilityBuiltin': '内置规则（旧版）',
      'settings.skillLibraryError': '读取 Skill 库失败：{message}',
      'skill.trigger': '规则',
      'skill.select': '检视 Skill',
      'skill.hint': '选择下一次检视使用哪个 Skill 的规则。',
      'skill.none': '未添加 Skill',
      'skill.noneHint': '请先在设置里添加 Skill。',
      'skill.switched': '检视规则：{name}',
      'skill.saveError': '切换检视 Skill 失败：{message}',
      'page.noSkillTitle': '还没有可用的检视 Skill',
      'page.noSkillBody': '请先在右上角「设置」里通过文件夹选择添加 Skill，再发起检视。{reason}',
      'prs.dateFilter': '时间范围',
      'prs.noOpenSelection': '请至少勾选一个未合入的 PR。',
      'prs.mergedNote': '已合入的 PR 只供查看（最多显示最近 200 个），可以标记已读，但不能检视或提交意见。',
      'prs.preset2': '近 2 天',
      'prs.presetToday': '今天',
      'prs.preset7': '近 7 天',
      'prs.preset30': '近 30 天',
      'prs.noMatchStatus': '没有符合这个状态的 PR。',
      'findings.noMatch': '没有符合这个筛选条件的意见。',
      'prs.untitled': '（无标题）',
      'row.clean': '无问题',
      'detail.staleShort': '检视于 {sha}',
      'finding.flag.published': '已提交',
      'finding.flag.draft': '草稿',
      'finding.flag.unknown': '结果未知',
      'finding.flag.stale': '已过期',
      'finding.flag.rejected': '已驳回',
      'prs.filter.reviewed': '已检视',
      'prs.filter.unreviewed': '未检视',
      'prs.filter.high': '含 P0 / P1',
      'prs.filter.stale': '已过期',
      'prs.search': '搜索 PR',
      'prs.searchPlaceholder': 'PR 号、标题、提交人、分支',
      'prs.sort': '排序',
      'prs.sort.open-first': '未合入优先',
      'prs.sort.updated-desc': '最近更新',
      'prs.sort.updated-asc': '最早更新',
      'prs.sort.created-desc': '最新创建',
      'prs.sort.created-asc': '最早创建',
      'prs.sort.number-desc': 'PR 号从大到小',
      'prs.sort.number-asc': 'PR 号从小到大',
      'prs.sort.lines-desc': '变更行数最多',
      'prs.sort.findings-desc': '意见数最多',
      'prs.dateField': '时间字段',
      'prs.field.updated': '更新时间',
      'prs.field.created': '创建时间',
      'prs.from': '起始日期',
      'prs.to': '结束日期',
      'prs.clearFilters': '清除筛选',
      'prs.showing': '显示 {shown} / {total}',
      'prs.noMatch': '没有符合当前筛选条件的 PR。',
      'model.trigger': '模型',
      'model.select': '选择模型',
      'model.follow': '跟随 DSH 默认模型',
      'model.followCaption': '当前 {model}',
      'model.searchPlaceholder': '搜索模型',
      'model.loading': '正在加载模型…',
      'model.empty': '没有可用模型。',
      'model.noMatch': '没有匹配的模型。',
      'model.error': '加载模型失败：{message}',
      'model.retry': '重试',
      'model.back': '返回',
      'model.effortTitle': '推理强度',
      'model.effortDefault': '默认',
      'model.effortDefaultCaption': '由模型自行决定',
      'model.saveError': '保存模型失败：{message}',
      'model.pluginCaption': '由插件配置指定',
      'model.unavailable': '不在当前目录中',
      'prs.empty': '这个仓库当前没有打开的 PR。',
      'prs.selectAll': '全选',
      'prs.selected': '已选 {count} 个',
      'prs.reviewSelected': '检视所选（{count}）',
      'prs.reviewing': '检视中…',
      'prs.noSelection': '请至少勾选一个 PR。',
      'prs.started': '已开始检视 {count} 个 PR。',
      'prs.startedSkipped': '已开始 {started} 个；跳过 {skipped} 个（正在检视、正在提交/追问或该提交已检视）。',
      'prs.batchCapped': '这次只提交了前 {max} 个（共选中 {total} 个未合入），其余仍保持勾选，可再次点击继续。',
      'prs.clearSelection': '清空',
      'prs.jobsTitle': '检视进度',
      'prs.jobRow': '#{number} {stage}',
      'prs.errorTitle': '读取 PR 列表失败',
      'row.reviewed': '{count} 条意见',
      'row.published': '{count} 条已提交',
      'row.rejected': '已驳回 {count} 条',
      'row.stale': '已过期',
      'row.notReviewed': '未检视',
      'row.running': '检视中…',
      'row.queued': '排队中',
      'row.error': '检视失败',
      'row.skipped': '已跳过',
      'detail.loading': '加载检视结果…',
      'detail.noReview': '这个 PR 还没有当前提交的检视结果。可以勾选后批量检视，或点击「检视此 PR」。',
      'detail.reviewThis': '检视此 PR',
      'detail.reReview': '重新检视此 PR',
      'detail.open': '在 GitCode 打开',
      'detail.stale': 'PR 已有新提交，当前意见基于旧提交，可能已不适用；请重新检视后再提交。',
      'detail.reviewedAt': '检视于 {time}',
      'detail.head': 'PR head {sha}',
      'detail.model': '模型 {model}',
      'detail.capability': '规则 {name}',
      'detail.runningStage': '正在检视：{stage}',
      'detail.reviewFailedTitle': '检视失败',
      'detail.reReviewConfirm': '重新检视会用新结果替换当前本地检视记录，现有的质疑对话和已提交标记会从本地消失；GitCode 上已提交的评论不受影响。',
      'detail.reReviewConfirmAction': '确认重新检视',
      'detail.cancel': '取消',
      'detail.errorTitle': '加载检视结果失败',
      'verified.title': '已核验项',
      'warnings.title': '丢弃/警告',
      'review.omittedWarning': '检视上下文不完整，被省略或截断的文件中可能还有未发现的问题。',
      'review.omittedTitle': '上下文缺失/截断（{count}）',
      'review.batchTitle': '分批覆盖（{count} 批）',
      'review.batchLine': '第 {index} 批：{files} 个文件，已展开 {reviewed} 个{scale}',
      'review.batchScale': '（上下文缩减到 {percent}%）',
      'review.batchFailed': '第 {index} 批失败：{message}',
      'detail.batches': '分批检视：{count} 批',
      'review.coverage': '本 PR 共 {total} 个文件，本次只检视了其中 {reviewed} 个文件的 diff；其余文件不在本次检视范围内。',
      'findings.empty': '本 PR 未发现新引入的问题。',
      'finding.description': '问题描述',
      'finding.suggestion': '建议',
      'finding.question': '质疑',
      'finding.reject': '驳回',
      'finding.restore': '恢复',
      'finding.rejectTitle': '驳回这条意见：不会提交，并会作为误报案例保存，用于以后检视时避免重犯。',
      'finding.rejectReasonLabel': '为什么不成立？（可选，会作为误报案例沉淀）',
      'finding.rejectPlaceholder': '例如：触发路径不成立；依赖当前 PR 材料里没有的数据；基线已有同样行为；只是建议不是缺陷。',
      'finding.rejectConfirm': '确认驳回',
      'finding.rejectCancel': '取消',
      'finding.rejecting': '保存中…',
      'finding.rejectError': '驳回失败',
      'finding.rejected': '已驳回',
      'finding.rejectedNote': '已驳回：不会提交，并已记入误报案例。',
      'finding.rejectedReason': '驳回原因：{reason}',
      'finding.rejectedPublishTip': '已驳回的意见不能提交，恢复后才能提交。',
      'finding.threadTitle': '质疑与回复',
      'finding.threadTurn': '第 {index} 轮',
      'finding.followUpPlaceholder': '继续追问这条意见…',
      'finding.followUpSend': '继续追问',
      'finding.followUpHint': 'Ctrl/Cmd+Enter 发送；助手会看到整段对话。',
      'finding.publish': '提检视意见',
      'finding.published': '已提交 · note {id}',
      'finding.publishedNoId': '已作为行内评论提交',
      'finding.publishedBody': '已提交正文',
      'finding.unknown': '提交结果未知，请先到 PR 页面确认，再重试。',
      'finding.retryPublish': '重新核对/提交',
      'finding.stalePublish': '重新检视后可提交',
      'finding.reviewRunning': '检视中',
      'finding.snippet': '锚点代码',
      'finding.askPlaceholder': '输入你的质疑或追问…',
      'finding.send': '发送',
      'finding.sending': '思考中…',
      'finding.cancel': '取消',
      'finding.sendHint': 'Ctrl/Cmd+Enter 发送',
      'finding.answer': '回答',
      'finding.asked': '追问',
      'finding.askError': '追问失败',
      'prs.group.lgtm': '加分',
      'prs.filter.lgtm': '已加分',
      'prs.lgtmDone': '已加分（{count}）',
      'prs.lgtmDoneTip': '选中的未合入 PR 都已有你的 /lgtm 评论。',
      'detail.lgtmDone': '已加分 ✓',
      'detail.lgtmDoneTip': '当前账号已经在这个 PR 下评论过 /lgtm。',
      'command.label': '自然语言指令',
      'command.placeholder': '输入指令：如「RecSDK 仓库，检视一下 3456、438 等 PR」或「RecSDK 3456 加分」',
      'command.run': '执行',
      'command.running': '识别中…',
      'command.empty': '请先输入指令。',
      'prs.lgtm': '加分（/lgtm）（{count}）',
      'detail.lgtm': '加分（/lgtm）',
      'prs.lgtmTip': '给选中的未合入 PR 评论 /lgtm',
      'row.lgtm': '已加分',
      'lgtm.title': '加分（评论 /lgtm）',
      'lgtm.target': '{repo} · {numbers}',
      'lgtm.hint': '这会直接在 GitCode 上给下面每个 PR 评论一条公开的「/lgtm」。是否批准、加标签由仓库机器人决定；插件不会合并 PR。',
      'lgtm.alreadyHint': '如果当前账号已经在某个 PR 下评论过「/lgtm」，会跳过，不重复发送。',
      'lgtm.confirm': '确认加分',
      'lgtm.submitting': '提交中…',
      'lgtm.cancel': '取消',
      'lgtm.close': '关闭',
      'lgtm.done': '完成',
      'lgtm.error': '加分失败：{message}',
      'lgtm.noOpen': '没有选中的未合入 PR。',
      'lgtm.mergedTip': '已合入或已关闭的 PR 不能加分。',
      'lgtm.summary': '已评论 {posted}，已存在 {already}，跳过 {skipped}，失败 {failed}。',
      'lgtm.result.posted': '已评论 /lgtm',
      'lgtm.result.already': '已有你的 /lgtm 评论（未重复发送）',
      'lgtm.result.skipped': '已跳过：{reason}',
      'lgtm.result.error': '失败：{message}',
      'modal.title': '提交行内检视意见',
      'modal.target': '目标：{path}:{line}',
      'modal.hint': '确认后会立即作为 GitCode 行内 diff 评论发布，发布后无法可靠删除或修改。请先检查正文。',
      'modal.plainHint': '纯文本格式：首行【分类】标题，空行后「问题描述：…」，空行后「建议：…」。',
      'modal.confirm': '确认提交',
      'modal.submitting': '提交中…',
      'modal.close': '取消',
      'modal.errorsTitle': '格式自检未通过',
      'modal.duplicateTitle': '同一锚点已有评论',
      'modal.duplicateBody': '同一文件同一行已经有行内评论。如果确认不是重复，可以继续提交。',
      'modal.duplicateForce': '仍然提交',
      'modal.unknownTitle': '提交结果未知',
      'modal.unknownBody': '请求可能已到达 GitCode。请先到 PR 页面确认评论是否出现，稍等片刻后刷新重试。',
      'modal.staleTitle': 'PR 已有新提交',
      'modal.alreadyPublishedTitle': '这条意见已经提交过',
      'modal.reload': '刷新检视结果',
      'modal.errorPrefix': '提交失败',
    }

    const CSS = `
      .gcr-root {
        --gcr-bg: var(--dsw-alias-bg-base);
        --gcr-surface: var(--dsw-alias-bg-layer-1);
        --gcr-surface-2: var(--dsw-alias-bg-layer-2);
        --gcr-border: var(--dsw-alias-border-l1);
        --gcr-border-strong: var(--dsw-alias-border-l2);
        --gcr-text: var(--dsw-alias-label-primary);
        --gcr-muted: var(--dsw-alias-label-secondary);
        --gcr-brand: var(--dsw-alias-brand-primary);
        --gcr-ok: var(--dsw-alias-state-success-primary);
        --gcr-warn: var(--dsw-alias-state-warn-primary);
        --gcr-err: var(--dsw-alias-state-error-primary);
        --gcr-idle: var(--dsw-alias-state-idle-primary);
        --gcr-merged: var(--dsw-alias-state-business-primary, #7c5cdb);
        box-sizing: border-box;
        position: relative;
        display: flex; flex-direction: column;
        height: 100%; min-height: 0; overflow: hidden;
        background: var(--gcr-bg); color: var(--gcr-text);
        font-size: 14px; line-height: 1.6;
      }
      .gcr-root *, .gcr-root *::before, .gcr-root *::after { box-sizing: border-box; }
      body[data-ds-dark-theme] .gcr-root { color-scheme: dark; }
      .gcr-top {
        flex: 0 1 auto; min-height: 0; max-height: 62%; overflow-y: auto; overscroll-behavior: contain;
        padding: 0 clamp(16px, 2vw, 24px); border-bottom: 1px solid var(--gcr-border); background: var(--gcr-bg);
      }
      .gcr-top[data-overview='false'] { flex: none; max-height: none; overflow: visible; }
      .gcr-overview-wrap { padding: 0 0 12px; }
      .gcr-body {
        container: gcr-body / inline-size;
        flex: 1 1 380px; min-height: 380px; overflow-y: auto; padding: 12px clamp(16px, 2vw, 24px) 16px;
      }
      .gcr-head {
        display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px;
        padding: 14px 0 10px;
      }
      html[data-platform='darwin'] .gcr-head { padding-top: calc(14px + var(--dsh-frame-top-clearance, 0px)); }
      .gcr-heading { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .gcr-heading h1 { margin: 0; font-size: 17px; line-height: 24px; font-weight: 600; white-space: nowrap; }
      .gcr-model-line { color: var(--gcr-muted); font-size: 12px; line-height: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gcr-head-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .gcr-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--gcr-muted); }
      .gcr-field select {
        min-width: 220px; height: 32px; padding: 0 28px 0 10px; border: 1px solid var(--gcr-border-strong);
        border-radius: 8px; background: var(--gcr-surface); color: var(--gcr-text); font: inherit; font-size: 13px;
      }
      .gcr-btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        min-height: 34px; padding: 0 12px; border: 1px solid var(--gcr-border-strong); border-radius: 8px;
        background: transparent; color: var(--gcr-text); font: inherit; font-size: 13px; line-height: 20px;
        cursor: pointer; white-space: nowrap;
      }
      .gcr-btn:hover:not(:disabled) { background: var(--gcr-surface-2); }
      .gcr-btn:active:not(:disabled) { background: var(--gcr-surface); }
      .gcr-btn:disabled { opacity: 0.55; cursor: default; }
      .gcr-btn--primary { background: var(--gcr-brand); border-color: var(--gcr-brand); color: var(--gcr-bg); }
      .gcr-btn--primary:hover:not(:disabled) { background: var(--gcr-brand); opacity: 0.9; }
      .gcr-btn--small { min-height: 28px; padding: 0 9px; border-radius: 7px; font-size: 12px; }
      .gcr-btn--link { border: 0; padding: 0; min-height: 0; background: none; color: var(--gcr-brand); }
      .gcr-btn--danger { border-color: color-mix(in srgb, var(--gcr-err) 55%, var(--gcr-border-strong)); color: var(--gcr-err); }
      .gcr-btn--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--gcr-err) 10%, transparent); }
      .gcr-btn--link:hover:not(:disabled) { background: none; text-decoration: underline; text-underline-offset: 3px; }
      .gcr-btn:focus-visible, .gcr-field select:focus-visible, .gcr-pr-main:focus-visible,
      .gcr-finding-question textarea:focus-visible, .gcr-modal textarea:focus-visible, .gcr-pr-check:focus-visible {
        outline: 2px solid var(--gcr-brand); outline-offset: 1px;
      }
      .gcr-banner {
        display: flex; flex-wrap: wrap; align-items: flex-start; gap: 10px;
        margin-top: 12px; padding: 10px 12px; border: 1px solid var(--gcr-border); border-radius: 10px;
        background: var(--gcr-surface);
      }
      .gcr-banner--warn { border-color: color-mix(in srgb, var(--gcr-warn) 45%, var(--gcr-border)); }
      .gcr-banner--err { border-color: color-mix(in srgb, var(--gcr-err) 45%, var(--gcr-border)); }
      .gcr-banner-body { flex: 1 1 260px; min-width: 0; }
      .gcr-banner-title { font-weight: 500; }
      .gcr-banner-text { margin-top: 2px; color: var(--gcr-muted); font-size: 12px; line-height: 19px; overflow-wrap: anywhere; }
      .gcr-notice { margin-top: 12px; padding: 8px 12px; border-radius: 9px; background: var(--gcr-surface); color: var(--gcr-muted); font-size: 12px; }
      /* Three-pane workspace: PR list | findings | finding detail. Each pane
         scrolls on its own, so the detail never sits below a long list. The two
         first panes take their width from --gcr-w1 / --gcr-w2, which the
         splitters between the panes change; the detail pane takes the rest. */
      .gcr-layout {
        display: grid; grid-template-columns: var(--gcr-w1, 320px) 12px var(--gcr-w2, 280px) 12px minmax(0, 1fr);
        column-gap: 0; row-gap: 12px; height: 100%; min-height: 0;
      }
      .gcr-layout[data-has-review='false'] { grid-template-columns: var(--gcr-w1, 320px) 12px minmax(0, 1fr); }
      .gcr-pane--list { grid-column: 1; grid-row: 1; }
      .gcr-splitter--list { grid-column: 2; grid-row: 1; }
      .gcr-pane--findings { grid-column: 3; grid-row: 1; }
      .gcr-splitter--findings { grid-column: 4; grid-row: 1; }
      .gcr-pane--detail { grid-column: 5; grid-row: 1; }
      .gcr-layout[data-has-review='false'] .gcr-pane--detail { grid-column: 3; grid-row: 1; }
      .gcr-pane {
        display: flex; flex-direction: column; min-width: 0; min-height: 0;
        border: 1px solid var(--gcr-border); border-radius: 12px; background: var(--gcr-surface); overflow: hidden;
      }
      .gcr-pane-head { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 10px 12px 8px; border-bottom: 1px solid var(--gcr-border); }
      .gcr-pane-title { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
      .gcr-pane-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
      .gcr-splitter {
        display: flex; align-items: center; justify-content: center; min-width: 0; padding: 0; border: 0;
        background: none; color: inherit; font: inherit; cursor: col-resize; touch-action: none; user-select: none;
      }
      .gcr-splitter::before {
        content: ''; width: 2px; height: 32px; border-radius: 2px; background: var(--gcr-border-strong);
        transition: background-color 120ms ease, height 120ms ease;
      }
      .gcr-splitter:hover::before, .gcr-splitter:focus-visible::before, .gcr-splitter[data-dragging='true']::before {
        background: var(--gcr-brand); height: 48px;
      }
      .gcr-splitter:focus-visible { outline: none; }
      @media (prefers-reduced-motion: reduce) { .gcr-splitter::before { transition: none; } }
      /* Too narrow for three panes: the list goes on top, findings and detail
         share the row below, and the splitters step aside. */
      @container gcr-body (width < 780px) {
        .gcr-layout { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); grid-template-rows: minmax(160px, 1fr) minmax(200px, 1.2fr); }
        .gcr-layout[data-has-review='false'] { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
        .gcr-splitter { display: none; }
        .gcr-pane--list { grid-column: 1 / -1; grid-row: 1; }
        .gcr-pane--findings { grid-column: 1; grid-row: 2; }
        .gcr-pane--detail { grid-column: 2; grid-row: 2; }
        .gcr-layout[data-has-review='false'] .gcr-pane--detail { grid-column: 1; grid-row: 1; }
      }
      @container gcr-body (width < 520px) {
        .gcr-layout, .gcr-layout[data-has-review='false'] { display: flex; flex-direction: column; overflow-y: auto; }
        .gcr-pane { flex: none; min-height: 320px; max-height: 70vh; }
      }
      /* Overview header: a hero strip of outcome figures followed by three
         cards (severity mix, category ranking, throughput). Every colour is a
         theme state token so light and dark themes stay consistent. */
      .gcr-overview { container: gcr-overview / inline-size; display: flex; flex-direction: column; gap: 10px; margin-top: 14px; }
      .gcr-hero {
        position: relative; overflow: hidden; display: grid; grid-template-columns: minmax(220px, 1.4fr) repeat(4, minmax(120px, 1fr));
        align-items: stretch; gap: 0; padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1);
      }
      body:not([data-ds-dark-theme]) .gcr-hero { box-shadow: var(--dsw-shadow-lv1, 0 1px 2px rgba(0, 0, 0, 0.06)), var(--dsw-shadow-lv1-blur, 0 4px 12px rgba(0, 0, 0, 0.04)); }
      .gcr-hero::before {
        content: ''; position: absolute; inset: 0 auto 0 0; width: 4px;
        background: linear-gradient(180deg, var(--dsw-alias-brand-primary), color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent));
      }
      .gcr-hero-lead { display: flex; flex-direction: column; justify-content: center; min-width: 0; padding-right: 16px; }
      .gcr-hero-lead-value { font-size: 32px; line-height: 38px; font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
      .gcr-hero-lead-label { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      .gcr-hero-lead-sub { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
      .gcr-hero-cell { display: flex; flex-direction: column; justify-content: center; gap: 2px; min-width: 0; padding: 0 14px; border-left: 1px solid var(--dsw-alias-border-l1); }
      .gcr-hero-cell-value { font-size: 22px; line-height: 28px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
      .gcr-hero-cell-label { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
      .gcr-hero-cell-sub { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
      .gcr-hero-cell[data-tone='err'] .gcr-hero-cell-value { color: var(--dsw-alias-state-error-primary); }
      .gcr-hero-cell[data-tone='warn'] .gcr-hero-cell-value { color: var(--dsw-alias-state-warn-primary); }
      .gcr-hero-cell[data-tone='ok'] .gcr-hero-cell-value { color: var(--dsw-alias-state-success-primary); }
      .gcr-hero-cell[data-tone='brand'] .gcr-hero-cell-value { color: var(--dsw-alias-brand-primary); }
      @container gcr-overview (width <= 900px) { .gcr-hero { grid-template-columns: repeat(2, minmax(0, 1fr)); } .gcr-hero-lead { grid-column: 1 / -1; padding: 0 0 10px; } .gcr-hero-cell { padding: 10px 14px 0 0; border-left: 0; border-top: 1px solid var(--dsw-alias-border-l1); } }
      @container gcr-overview (width <= 420px) { .gcr-hero { grid-template-columns: minmax(0, 1fr); } }
      .gcr-overview-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
      @container gcr-overview (width <= 900px) { .gcr-overview-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @container gcr-overview (width <= 600px) { .gcr-overview-grid { grid-template-columns: minmax(0, 1fr); } }
      .gcr-card { min-width: 0; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
      .gcr-card p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
      body:not([data-ds-dark-theme]) .gcr-card { border-radius: 12px; box-shadow: var(--dsw-shadow-lv1, 0 1px 2px rgba(0, 0, 0, 0.06)), var(--dsw-shadow-lv1-blur, 0 4px 12px rgba(0, 0, 0, 0.04)); }
      .gcr-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
      .gcr-card-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
      .gcr-card-sub { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
      /* Segmented bar: one strip split by severity with a legend underneath. */
      .gcr-stack { display: flex; height: 10px; gap: 2px; border-radius: 999px; overflow: hidden; background: var(--dsw-alias-bg-layer-2); }
      .gcr-stack > span { display: block; height: 100%; min-width: 0; }
      .gcr-stack > span[data-sev='P0'] { background: var(--dsw-alias-state-error-primary); }
      .gcr-stack > span[data-sev='P1'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 72%, var(--dsw-alias-state-warn-primary)); }
      .gcr-stack > span[data-sev='P2'] { background: var(--dsw-alias-state-warn-primary); }
      .gcr-stack > span[data-sev='P3'] { background: color-mix(in srgb, var(--dsw-alias-state-idle-primary) 70%, var(--dsw-alias-bg-layer-2)); }
      .gcr-legend { display: flex; flex-wrap: wrap; gap: 6px 12px; margin-top: 8px; }
      .gcr-legend-item { display: inline-flex; align-items: center; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
      .gcr-legend-dot { width: 8px; height: 8px; border-radius: 50%; }
      .gcr-legend-item b { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
      /* Horizontal ranking bars. */
      .gcr-rank { display: flex; flex-direction: column; gap: 6px; }
      .gcr-rank-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; align-items: center; }
      .gcr-rank-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 18px; }
      .gcr-rank-value { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 18px; font-variant-numeric: tabular-nums; }
      .gcr-rank-track { grid-column: 1 / -1; height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
      .gcr-rank-track > span { display: block; height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); }
      .gcr-rank-row[data-tone='warn'] .gcr-rank-track > span { background: var(--dsw-alias-state-warn-primary); }
      .gcr-rank-row[data-tone='err'] .gcr-rank-track > span { background: var(--dsw-alias-state-error-primary); }
      .gcr-rank-row[data-tone='ok'] .gcr-rank-track > span { background: var(--dsw-alias-state-success-primary); }
      .gcr-rank-empty { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      /* Column chart: reviews per hour, 24 thin columns. */
      .gcr-chart { display: flex; align-items: flex-end; gap: 2px; height: 56px; padding-top: 4px; }
      .gcr-chart-col { flex: 1 1 0; min-width: 0; display: flex; align-items: flex-end; height: 100%; }
      .gcr-chart-bar { width: 100%; min-height: 2px; border-radius: 2px 2px 0 0; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 70%, var(--dsw-alias-bg-layer-2)); }
      .gcr-chart-col[data-active='true'] .gcr-chart-bar { background: var(--dsw-alias-brand-primary); }
      .gcr-chart-axis { display: flex; justify-content: space-between; margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 14px; }
      /* Recent reviews: one row of chips, each opening that review. */
      .gcr-recent { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .gcr-recent-title { font-size: 12px; font-weight: 600; }
      .gcr-recent-hint { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
      .gcr-recent-chip {
        display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 9px;
        border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-bg-layer-1);
        color: inherit; font: inherit; font-size: 11px; line-height: 16px; cursor: pointer;
      }
      .gcr-recent-chip:hover { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
      .gcr-recent-chip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .gcr-recent-number { font-weight: 600; font-variant-numeric: tabular-nums; }
      .gcr-recent-count, .gcr-recent-time { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
      .gcr-recent-high { color: var(--dsw-alias-state-error-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
      /* The GitCode link is a filled button so it stands out from the meta text. */
      .gcr-open-link {
        display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 10px; border-radius: 8px;
        background: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-bg-base);
        font-size: 12px; font-weight: 600; line-height: 18px; text-decoration: none; white-space: nowrap;
      }
      .gcr-open-link:hover { filter: brightness(1.08); }
      .gcr-open-link:focus-visible { outline: 2px solid var(--dsw-alias-state-success-primary); outline-offset: 2px; }
      .gcr-detail-meta { align-items: center; }
      /* Repository picker: a custom menu so it always drops below the button
         instead of native select positioning, which opens upward when the last
         item is selected. */
      .gcr-repo { position: relative; min-width: 0; }
      .gcr-repo-trigger {
        display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 320px; height: 30px; padding: 0 8px 0 10px;
        border: 1px solid var(--gcr-border-strong); border-radius: 8px; background: var(--gcr-surface); color: var(--gcr-text);
        font: inherit; font-size: 13px; line-height: 20px; cursor: pointer;
      }
      .gcr-repo-trigger:hover { background: var(--gcr-surface-2); }
      .gcr-repo-trigger:focus-visible { outline: 2px solid var(--gcr-brand); outline-offset: 1px; }
      .gcr-repo-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
      .gcr-repo-chevron { flex: none; display: inline-flex; color: var(--gcr-muted); transition: transform 120ms ease; }
      .gcr-repo-chevron[data-open='true'] { transform: rotate(180deg); }
      @media (prefers-reduced-motion: reduce) { .gcr-repo-chevron { transition: none; } }
      .gcr-repo-menu {
        box-sizing: border-box; position: fixed; z-index: 1100; display: flex; flex-direction: column;
        min-width: 180px; max-width: min(360px, calc(100vw - 24px)); padding: 4px; overflow-x: hidden; overflow-y: auto;
        border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 10px);
        background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary);
        box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.18));
      }
      .gcr-repo-option {
        box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px; padding: 6px 8px;
        border: 0; border-radius: var(--dsw-radius-md, 8px); background: transparent; color: inherit; font: inherit;
        font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
      }
      @media (hover: hover) { .gcr-repo-option:hover { background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); } }
      .gcr-repo-option:focus-visible { outline: none; background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); }
      .gcr-repo-option[data-selected='true'] { font-weight: 600; }
      .gcr-repo-check { flex: none; display: inline-flex; width: 14px; color: var(--dsw-alias-label-primary); }
      .gcr-repo-option-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      /* Settings dialog */
      .gcr-settings-block { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--gcr-border); border-radius: 10px; background: var(--gcr-surface); }
      .gcr-settings-repos { display: flex; flex-wrap: wrap; gap: 6px; }
      .gcr-settings-repo { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 4px 0 9px; border: 1px solid var(--gcr-border-strong); border-radius: 999px; font-size: 12px; }
      .gcr-settings-remove { width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--gcr-muted); font: inherit; font-size: 14px; line-height: 1; cursor: pointer; }
      .gcr-settings-remove:hover:not(:disabled) { background: var(--gcr-surface-2); color: var(--gcr-err); }
      .gcr-settings-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .gcr-settings-input:disabled { opacity: 0.6; cursor: default; }
      .gcr-skill-list { display: flex; flex-direction: column; gap: 6px; }
      .gcr-skill-row { display: flex; align-items: flex-start; gap: 8px; padding: 7px 9px; border: 1px solid var(--gcr-border); border-radius: 8px; background: var(--gcr-bg); }
      .gcr-skill-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1 1 auto; }
      .gcr-skill-name { font-size: 13px; font-weight: 600; line-height: 18px; overflow-wrap: anywhere; }
      .gcr-skill-desc { color: var(--gcr-muted); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      /* Review skill picker: same menu behaviour as the repository picker. */
      .gcr-skill-picker { position: relative; min-width: 0; }
      .gcr-skill-trigger {
        display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 240px; height: 28px; padding: 0 6px 0 8px;
        border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary);
        font: inherit; font-size: 12px; line-height: 18px; cursor: pointer;
      }
      @media (hover: hover) { .gcr-skill-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); } }
      .gcr-skill-trigger:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--gcr-brand)); }
      .gcr-skill-trigger:disabled { opacity: 0.6; cursor: default; }
      .gcr-skill-trigger-label { flex: none; color: var(--dsw-alias-label-caption, var(--gcr-muted)); }
      .gcr-skill-trigger-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-weight: 500; }
      .gcr-skill-chevron { flex: none; display: inline-flex; color: var(--dsw-alias-label-caption, var(--gcr-muted)); transition: transform 120ms ease; }
      .gcr-skill-chevron[data-open='true'] { transform: rotate(180deg); }
      @media (prefers-reduced-motion: reduce) { .gcr-skill-chevron { transition: none; } }
      .gcr-skill-menu {
        box-sizing: border-box; position: fixed; z-index: 1100; display: flex; flex-direction: column;
        min-width: 180px; max-width: min(320px, calc(100vw - 24px)); padding: 4px; overflow-x: hidden; overflow-y: auto;
        border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 10px);
        background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary);
        box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.18));
      }
      .gcr-skill-option {
        box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 32px; padding: 5px 8px;
        border: 0; border-radius: var(--dsw-radius-md, 8px); background: transparent; color: inherit; font: inherit;
        font-size: 12px; line-height: 18px; text-align: left; cursor: pointer;
      }
      @media (hover: hover) { .gcr-skill-option:hover { background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); } }
      .gcr-skill-option:focus-visible { outline: none; background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); }
      .gcr-skill-option[data-selected='true'] { font-weight: 600; }
      .gcr-skill-option-check { flex: none; display: inline-flex; width: 14px; color: var(--dsw-alias-label-primary); }
      .gcr-skill-option-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gcr-settings-input { flex: 1 1 200px; min-width: 0; height: 30px; padding: 0 9px; border: 1px solid var(--gcr-border-strong); border-radius: 8px; background: var(--gcr-bg); color: var(--gcr-text); font: inherit; font-size: 13px; }
      .gcr-settings-input:focus-visible { outline: 2px solid var(--gcr-brand); outline-offset: 1px; }
      .gcr-settings-token { margin: 0; font-size: 12px; line-height: 18px; color: var(--gcr-warn); }
      .gcr-settings-token.is-set { color: var(--gcr-ok); }
      /* Model picker: the composer's model seat, rebuilt for this page. */
      .gcr-model { position: relative; min-width: 0; }
      .gcr-model-trigger {
        display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 360px; height: 28px; padding: 0 4px 0 8px;
        border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary);
        font: inherit; font-size: 13px; line-height: 20px; font-weight: 400; cursor: pointer;
      }
      @media (hover: hover) { .gcr-model-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); } }
      .gcr-model-trigger:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); }
      .gcr-model-trigger:disabled { opacity: 0.6; cursor: default; }
      .gcr-model-trigger-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gcr-model-trigger-effort {
        flex-shrink: 1000; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary));
      }
      .gcr-model-chevron { flex: none; color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary)); transition: transform 120ms ease; }
      .gcr-model-chevron[data-open='true'] { transform: rotate(180deg); }
      .gcr-model-menu {
        box-sizing: border-box; position: fixed; z-index: 1100; display: flex; flex-direction: column;
        min-width: min(240px, calc(100vw - 24px)); max-width: min(420px, calc(100vw - 24px)); max-height: min(360px, calc(100dvh - 96px));
        padding: 4px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 10px);
        background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary);
        box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.18));
      }
      .gcr-model-search { flex: none; margin: 2px 0 3px; }
      .gcr-model-search input {
        width: 100%; height: 28px; padding: 5px 7px; border: 0; border-radius: var(--dsw-radius-md, 8px);
        background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; outline: none;
      }
      .gcr-model-search input:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); }
      .gcr-model-search input::placeholder { color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary)); }
      @media (pointer: coarse) { .gcr-model-search input { font-size: 16px; } }
      .gcr-model-groups { min-height: 0; overflow-x: hidden; overflow-y: auto; }
      .gcr-model-group {
        padding: 6px 7px 2px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
        font-size: 11px; line-height: 16px;
      }
      .gcr-model-option {
        box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px; padding: 5px 7px;
        border: 0; border-radius: var(--dsw-radius-md, 8px); background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
      }
      @media (hover: hover) { .gcr-model-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); } }
      .gcr-model-option:focus-visible { outline: none; background: var(--dsw-alias-interactive-bg-hover, var(--gcr-surface-2)); }
      .gcr-model-option:disabled { color: var(--dsw-alias-label-dimmed, var(--dsw-alias-label-secondary)); cursor: default; }
      .gcr-model-option-copy { display: flex; flex: 1; flex-direction: column; min-width: 0; }
      .gcr-model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 18px; }
      .gcr-model-caption {
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-size: 11px; line-height: 16px;
      }
      .gcr-model-check, .gcr-model-more { flex: none; display: inline-flex; width: 14px; color: var(--dsw-alias-label-primary); }
      .gcr-model-more { width: 12px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
      .gcr-model-status { padding: 8px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-size: 12px; line-height: 18px; }
      .gcr-model-error {
        margin: 2px; padding: 6px 7px; border-radius: var(--dsw-radius-md, 8px);
        background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-state-error-primary);
        font-size: 11px; line-height: 16px; overflow-wrap: anywhere;
      }
      .gcr-toolbar { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--gcr-border); background: var(--gcr-surface); }
      .gcr-toolbar input, .gcr-toolbar select {
        min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--gcr-border-strong); border-radius: 7px;
        background: var(--gcr-bg); color: var(--gcr-text); font: inherit; font-size: 12px;
      }
      .gcr-toolbar input[type='search'] { flex: 1 1 120px; }
      .gcr-toolbar input[type='date'] { flex: 0 1 124px; width: 124px; }
      .gcr-toolbar input:focus-visible, .gcr-toolbar select:focus-visible { outline: 2px solid var(--gcr-brand); outline-offset: 1px; }
      .gcr-seg { display: inline-flex; flex-wrap: wrap; max-width: 100%; padding: 2px; gap: 2px; border: 1px solid var(--gcr-border-strong); border-radius: 8px; background: var(--gcr-bg); }
      .gcr-seg button { height: 22px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--gcr-muted); font: inherit; font-size: 11px; line-height: 18px; cursor: pointer; }
      .gcr-seg button:hover { color: var(--gcr-text); }
      .gcr-seg button[data-active='true'] { background: var(--gcr-brand); color: var(--gcr-bg); }
      .gcr-pr-main {
        display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-rows: auto auto; gap: 0 8px; align-items: center; width: 100%;
        padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
      }
      .gcr-muted { color: var(--gcr-muted); font-size: 12px; }
      .gcr-list-actions { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--gcr-border); }
      .gcr-command { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--gcr-border); background: var(--gcr-surface); }
      .gcr-command input {
        flex: 1 1 auto; min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--gcr-border-strong); border-radius: 7px;
        background: var(--gcr-bg); color: var(--gcr-text); font: inherit; font-size: 12px;
      }
      .gcr-command input:focus-visible { outline: 2px solid var(--gcr-brand); outline-offset: 1px; }
      .gcr-lgtm-list { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
      .gcr-lgtm-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; padding: 6px 8px; border: 1px solid var(--gcr-border); border-radius: 8px; background: var(--gcr-bg); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
      .gcr-lgtm-row[data-status='error'] { border-color: color-mix(in srgb, var(--gcr-err) 45%, var(--gcr-border)); }
      .gcr-lgtm-row[data-status='posted'] { border-color: color-mix(in srgb, var(--gcr-ok) 45%, var(--gcr-border)); }
      .gcr-lgtm-number { font-weight: 600; }
      .gcr-lgtm-status { color: var(--gcr-muted); }
      .gcr-action-group { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-left: auto; }
      .gcr-list-actions .gcr-action-group .gcr-btn { min-height: 28px; }
      .gcr-card-empty .gcr-card-sub { margin-top: 4px; white-space: normal; }
      .gcr-overview + .gcr-layout { margin-top: 10px; }
      .gcr-select-all { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--gcr-muted); cursor: pointer; }
      .gcr-select-all input { accent-color: var(--gcr-brand); }
      .gcr-jobs { flex: none; margin: 8px 12px; padding: 8px; border-radius: 8px; background: var(--gcr-bg); border: 1px solid var(--gcr-border); }
      .gcr-list-note { flex: none; padding: 6px 12px 0; color: var(--gcr-muted); font-size: 11px; line-height: 16px; }
      .gcr-pr-check:disabled { opacity: 0.35; cursor: default; }
      .gcr-jobs-title { font-size: 12px; color: var(--gcr-muted); margin-bottom: 4px; }
      .gcr-job-row { display: flex; gap: 8px; align-items: baseline; font-size: 12px; line-height: 19px; }
      .gcr-job-row + .gcr-job-row { margin-top: 2px; }
      .gcr-job-row[data-status='error'] { color: var(--gcr-err); }
      .gcr-job-row[data-status='running'] .gcr-loader-dot { background: var(--gcr-brand); }
      .gcr-pr-list { margin: 0; padding: 4px; list-style: none; display: flex; flex-direction: column; gap: 3px; }
      /* Rows are filled by state so merged and open pull requests are told apart
         at a glance: open = green, merged = business purple/blue, closed = red. */
      .gcr-pr-row {
        display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 8px; align-items: start;
        padding: 7px 6px; border-radius: 8px; border-left: 2px solid transparent;
        transition: background-color 120ms ease, box-shadow 120ms ease;
      }
      .gcr-pr-row[data-state='open'] { background: color-mix(in srgb, var(--gcr-ok) 10%, transparent); border-left-color: var(--gcr-ok); }
      .gcr-pr-row[data-state='merged'] { background: color-mix(in srgb, var(--gcr-merged) 18%, transparent); border-left-color: var(--gcr-merged); }
      .gcr-pr-row[data-state='closed'] { background: color-mix(in srgb, var(--gcr-err) 10%, transparent); border-left-color: var(--gcr-err); }
      .gcr-pr-row[data-state='open']:hover { background: color-mix(in srgb, var(--gcr-ok) 18%, transparent); }
      .gcr-pr-row[data-state='merged']:hover { background: color-mix(in srgb, var(--gcr-merged) 27%, transparent); }
      .gcr-pr-row[data-state='closed']:hover { background: color-mix(in srgb, var(--gcr-err) 18%, transparent); }
      .gcr-pr-row.is-active { box-shadow: inset 0 0 0 1.5px var(--gcr-brand); }
      .gcr-pr-row.is-active[data-state='open'] { background: color-mix(in srgb, var(--gcr-ok) 24%, transparent); }
      .gcr-pr-row.is-active[data-state='merged'] { background: color-mix(in srgb, var(--gcr-merged) 32%, transparent); }
      .gcr-pr-row.is-active[data-state='closed'] { background: color-mix(in srgb, var(--gcr-err) 24%, transparent); }
      /* A /lgtm sent by the current account: keep the state fill, add a brand
         rail and a labelled badge so the mark is not colour-only. */
      .gcr-pr-row[data-lgtm='true'] { border-left-color: var(--gcr-brand); }
      .gcr-pr-row[data-lgtm='true']:not(.is-active) { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gcr-brand) 42%, transparent); }
      .gcr-pr-row[data-lgtm='true'].is-active { box-shadow: inset 0 0 0 1.5px var(--gcr-brand); }
      .gcr-lgtm-badge {
        display: inline-flex; align-items: center; gap: 2px; padding: 0 6px; border-radius: 999px;
        background: color-mix(in srgb, var(--gcr-brand) 14%, transparent); color: var(--gcr-brand);
        font-size: 11px; line-height: 18px; font-weight: 600; white-space: nowrap;
      }
      @media (prefers-reduced-motion: reduce) { .gcr-pr-row { transition: none; } }
      .gcr-pr-check { flex: none; margin: 3px 0 0; accent-color: var(--gcr-brand); }
      .gcr-unread-dot { flex: none; align-self: center; width: 6px; height: 6px; border-radius: 50%; background: var(--gcr-brand); }
      .gcr-read-badge {
        display: inline-flex; align-items: center; gap: 2px; padding: 0 5px; border-radius: 999px;
        background: color-mix(in srgb, var(--gcr-text) 10%, transparent); color: var(--gcr-muted);
        font-size: 10px; line-height: 15px; font-weight: 600; white-space: nowrap;
      }
      .gcr-pr-title { grid-column: 1; grid-row: 1; min-width: 0; display: flex; gap: 6px; align-items: baseline; font-size: 13px; line-height: 19px; }
      .gcr-pr-row.is-active .gcr-pr-title { font-weight: 600; }
      .gcr-pr-title-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gcr-pr-number { flex: none; color: var(--gcr-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
      .gcr-pr-status { grid-column: 2; grid-row: 1; display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px; min-width: 64px; font-size: 11px; line-height: 18px; white-space: nowrap; color: var(--gcr-muted); }
      .gcr-pr-meta { grid-column: 1 / -1; grid-row: 2; color: var(--gcr-muted); font-size: 11px; line-height: 17px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gcr-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--gcr-idle); }
      .gcr-pr-status[data-tone='ok'] { color: var(--gcr-ok); } .gcr-pr-status[data-tone='ok'] .gcr-dot { background: var(--gcr-ok); }
      .gcr-pr-status[data-tone='info'] { color: var(--gcr-brand); } .gcr-pr-status[data-tone='info'] .gcr-dot { background: var(--gcr-brand); animation: gcr-pulse 1.2s ease-in-out infinite; }
      @media (prefers-reduced-motion: reduce) { .gcr-pr-status[data-tone='info'] .gcr-dot { animation: none; } }
      .gcr-pr-status[data-tone='warn'] { color: var(--gcr-warn); } .gcr-pr-status[data-tone='warn'] .gcr-dot { background: var(--gcr-warn); }
      .gcr-pr-status[data-tone='err'] { color: var(--gcr-err); } .gcr-pr-status[data-tone='err'] .gcr-dot { background: var(--gcr-err); }
      .gcr-pr-status[data-tone='merged'] { color: var(--gcr-merged); font-weight: 600; } .gcr-pr-status[data-tone='merged'] .gcr-dot { background: var(--gcr-merged); }
      .gcr-pr-status[data-tone='closed'] { color: var(--gcr-err); } .gcr-pr-status[data-tone='closed'] .gcr-dot { background: var(--gcr-err); }
      .gcr-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; width: 100%; }
      .gcr-filters .gcr-seg button[data-active='true'] { font-weight: 600; }
      .gcr-chips { display: flex; flex-wrap: wrap; gap: 4px; }
      .gcr-chip {
        display: inline-flex; align-items: center; max-width: 100%; padding: 0 6px; border-radius: 999px;
        background: var(--gcr-surface-2); color: var(--gcr-muted); font-size: 11px; line-height: 18px;
      }
      .gcr-chip--info { background: color-mix(in srgb, var(--gcr-brand) 12%, transparent); color: var(--gcr-brand); }
      .gcr-chip--ok { background: color-mix(in srgb, var(--gcr-ok) 12%, transparent); color: var(--gcr-ok); }
      .gcr-chip--warn { background: color-mix(in srgb, var(--gcr-warn) 14%, transparent); color: var(--gcr-warn); }
      .gcr-chip--err { background: color-mix(in srgb, var(--gcr-err) 12%, transparent); color: var(--gcr-err); }
      .gcr-detail-head { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; }
      .gcr-detail-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 6px; width: 100%; }
      .gcr-detail-title { margin: 0; font-size: 14px; line-height: 21px; font-weight: 600; overflow-wrap: anywhere; }
      .gcr-detail-meta { display: flex; flex-wrap: wrap; gap: 2px 10px; color: var(--gcr-muted); font-size: 11px; line-height: 17px; }
      .gcr-detail-pane-body { display: flex; flex-direction: column; gap: 10px; padding: 12px; }
      .gcr-finding-list { padding: 4px; }
      .gcr-finding-row {
        display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 0 8px; align-items: start; width: 100%;
        padding: 8px; border: 0; border-left: 2px solid transparent; border-radius: 8px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer;
      }
      .gcr-finding-row:hover { background: var(--gcr-surface-2); }
      .gcr-finding-row.is-active { background: color-mix(in srgb, var(--gcr-brand) 10%, transparent); border-left-color: var(--gcr-brand); }
      .gcr-finding-row-top { grid-column: 2; grid-row: 1; display: flex; align-items: center; gap: 6px; min-width: 0; }
      .gcr-finding-row-title { grid-column: 2; grid-row: 2; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 19px; }
      .gcr-finding-row.is-active .gcr-finding-row-title { font-weight: 600; }
      .gcr-finding-row-meta { grid-column: 2; grid-row: 3; color: var(--gcr-muted); font-size: 11px; line-height: 17px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gcr-finding-row-flags { grid-column: 3; grid-row: 1 / span 3; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
      .gcr-finding-row-sev { grid-column: 1; grid-row: 1; }
      .gcr-flag { display: inline-flex; align-items: center; gap: 3px; font-size: 10px; line-height: 15px; color: var(--gcr-muted); white-space: nowrap; }
      .gcr-flag[data-tone='ok'] { color: var(--gcr-ok); }
      .gcr-flag[data-tone='warn'] { color: var(--gcr-warn); }
      .gcr-flag[data-tone='err'] { color: var(--gcr-err); }
      .gcr-flag[data-tone='brand'] { color: var(--gcr-brand); }
      .gcr-sev { flex: none; }
      .gcr-sev--p0 { background: var(--gcr-err); color: var(--gcr-bg); }
      .gcr-sev--p1 { background: var(--gcr-err); color: var(--gcr-bg); box-shadow: inset 0 0 0 1px var(--gcr-bg); }
      .gcr-detail-meta a { color: var(--gcr-brand); text-decoration: none; }
      .gcr-detail-meta a:hover { text-decoration: underline; }
      .gcr-detail-meta a:focus-visible { outline: 2px solid var(--gcr-brand); outline-offset: 2px; border-radius: 4px; }
      .gcr-loader { display: inline-flex; align-items: center; gap: 6px; color: var(--gcr-muted); font-size: 12px; }
      .gcr-loader-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--gcr-brand); animation: gcr-pulse 1.2s ease-in-out infinite; }
      @keyframes gcr-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
      @media (prefers-reduced-motion: reduce) { .gcr-loader-dot { animation: none; } }
      .gcr-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 180px; padding: 24px; text-align: center; color: var(--gcr-muted); }
      .gcr-empty h2 { margin: 0 0 6px; font-size: 15px; font-weight: 500; color: var(--gcr-text); }
      .gcr-empty p { margin: 0; max-width: 520px; font-size: 13px; }
      .gcr-empty .gcr-btn { margin-top: 14px; }
      .gcr-finding { margin-top: 10px; border: 1px solid var(--gcr-border); border-radius: 10px; padding: 12px; background: var(--gcr-surface); }
      .gcr-finding-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .gcr-finding-id { color: var(--gcr-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
      .gcr-finding-title { flex: 1 1 100%; margin-top: 2px; font-weight: 500; overflow-wrap: anywhere; }
      .gcr-finding-anchor { margin-top: 2px; color: var(--gcr-muted); font-size: 12px; overflow-wrap: anywhere; }
      .gcr-finding-anchor a { color: var(--gcr-brand); text-decoration: none; }
      .gcr-finding-anchor a:hover { text-decoration: underline; }
      .gcr-snippet {
        margin: 6px 0 0; padding: 8px 10px; border: 1px solid var(--gcr-border); border-radius: 8px;
        background: var(--gcr-bg); color: var(--gcr-text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12px; line-height: 1.5; white-space: pre; overflow-x: auto;
      }
      .gcr-finding-section { margin-top: 8px; }
      .gcr-finding-label { margin: 0 0 2px; color: var(--gcr-muted); font-size: 12px; }
      .gcr-finding-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; line-height: 21px; }
      .gcr-sev { display: inline-flex; align-items: center; padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 18px; font-weight: 500; }
      .gcr-sev--p0, .gcr-sev--p1 { background: color-mix(in srgb, var(--gcr-err) 12%, transparent); color: var(--gcr-err); }
      .gcr-sev--p2 { background: color-mix(in srgb, var(--gcr-warn) 14%, transparent); color: var(--gcr-warn); }
      .gcr-sev--p3 { background: var(--gcr-surface-2); color: var(--gcr-muted); }
      .gcr-finding-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
      .gcr-finding-status { color: var(--gcr-muted); font-size: 12px; overflow-wrap: anywhere; }
      .gcr-finding-status[data-tone='ok'] { color: var(--gcr-ok); }
      .gcr-finding-status[data-tone='warn'] { color: var(--gcr-warn); }
      .gcr-finding-question { margin-top: 10px; }
      .gcr-finding-question textarea {
        width: 100%; min-height: 64px; resize: vertical; padding: 8px 10px; border: 1px solid var(--gcr-border-strong);
        border-radius: 8px; background: var(--gcr-bg); color: var(--gcr-text); font: inherit; line-height: 1.5;
      }
      .gcr-finding-question-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
      .gcr-finding[data-status='rejected'] { border-style: dashed; }
      .gcr-reject-form { padding: 8px 10px; border: 1px solid var(--gcr-border); border-radius: 8px; background: var(--gcr-bg); }
      .gcr-thread { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; }
      .gcr-thread-title { color: var(--gcr-muted); font-size: 11px; font-weight: 600; line-height: 16px; }
      .gcr-qa--turn { display: flex; flex-direction: column; gap: 4px; }
      .gcr-qa-turn-head { color: var(--gcr-muted); font-size: 10px; font-weight: 600; line-height: 14px; }
      .gcr-qa-row { display: flex; flex-direction: column; gap: 1px; }
      .gcr-qa-row + .gcr-qa-row { margin-top: 2px; padding-top: 5px; border-top: 1px solid var(--gcr-border); }
      .gcr-qa--answer .gcr-qa-label { color: var(--gcr-brand); font-weight: 600; }
      .gcr-finding-row[data-rejected='true'] .gcr-finding-row-title { color: var(--gcr-muted); text-decoration: line-through; }
      .gcr-qa-list { margin-top: 10px; display: flex; flex-direction: column; gap: 8px; }
      .gcr-qa { padding: 8px 10px; border-radius: 8px; background: var(--gcr-bg); border: 1px solid var(--gcr-border); }
      .gcr-qa-label { color: var(--gcr-muted); font-size: 11px; line-height: 17px; }
      .gcr-qa-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; line-height: 20px; }
      .gcr-qa + .gcr-qa { margin-top: 0; }
      .gcr-error-text { color: var(--gcr-err); font-size: 12px; line-height: 19px; overflow-wrap: anywhere; }
      .gcr-details { margin-top: 10px; border: 1px solid var(--gcr-border); border-radius: 10px; padding: 10px 12px; background: var(--gcr-surface); }
      .gcr-details summary { cursor: pointer; font-size: 13px; }
      .gcr-details ul { margin: 8px 0 0; padding-left: 18px; color: var(--gcr-muted); font-size: 12px; line-height: 20px; }
      .gcr-details li { white-space: pre-wrap; overflow-wrap: anywhere; }
      .gcr-warning { margin-top: 12px; padding: 9px 12px; border-radius: 9px; border: 1px solid color-mix(in srgb, var(--gcr-warn) 40%, var(--gcr-border)); background: var(--gcr-surface); font-size: 12px; line-height: 19px; }
      .gcr-modal-backdrop {
        position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
        padding: 24px; background: rgba(0, 0, 0, 0.45);
      }
      .gcr-modal {
        width: min(780px, 100%); max-height: calc(100vh - 48px); overflow-y: auto;
        display: flex; flex-direction: column; gap: 10px; padding: 18px;
        background: var(--dsw-alias-bg-overlay); color: var(--gcr-text);
        border: 1px solid var(--gcr-border-strong); border-radius: 14px;
        box-shadow: 0 16px 48px rgba(0, 0, 0, 0.28);
      }
      .gcr-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
      .gcr-modal-head h2 { margin: 0; font-size: 16px; line-height: 23px; font-weight: 500; }
      .gcr-modal-target { margin-top: 2px; color: var(--gcr-muted); font-size: 12px; overflow-wrap: anywhere; }
      .gcr-modal-finding { display: flex; flex-direction: column; gap: 2px; }
      .gcr-modal-hint { margin: 0; color: var(--gcr-muted); font-size: 12px; line-height: 19px; }
      .gcr-modal textarea {
        width: 100%; min-height: 240px; resize: vertical; padding: 10px; border: 1px solid var(--gcr-border-strong);
        border-radius: 8px; background: var(--gcr-bg); color: var(--gcr-text); font: inherit; line-height: 1.55;
      }
      .gcr-modal-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
      .gcr-modal-error { border: 1px solid color-mix(in srgb, var(--gcr-err) 45%, var(--gcr-border)); border-radius: 8px; padding: 8px 10px; background: var(--gcr-surface); }
      .gcr-modal-error-title { color: var(--gcr-err); font-weight: 500; font-size: 12px; }
      .gcr-modal-error ul { margin: 4px 0 0; padding-left: 18px; color: var(--gcr-text); font-size: 12px; line-height: 19px; }
      .gcr-modal-dupe { border: 1px solid color-mix(in srgb, var(--gcr-warn) 45%, var(--gcr-border)); border-radius: 8px; padding: 8px 10px; background: var(--gcr-surface); }
      .gcr-modal-dupe-title { color: var(--gcr-warn); font-weight: 500; font-size: 12px; }
      .gcr-modal-dupe ul { margin: 4px 0 0; padding-left: 18px; font-size: 12px; line-height: 19px; }
      .gcr-modal-dupe li { overflow-wrap: anywhere; }
      @media (max-width: 560px) {
        .gcr-modal { padding: 14px; }
        .gcr-modal-backdrop { padding: 10px; }
      }
    `

    function shortSha(value) {
      return String(value || '').slice(0, 12)
    }

    function formatTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString()
    }

    function formatShortTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      const pad = (number) => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function formatCount(value) {
      const number = Number(value)
      return Number.isFinite(number) ? number.toLocaleString() : '0'
    }

    function formatDuration(ms) {
      const total = Math.max(0, Math.round((Number(ms) || 0) / 1000))
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (hours > 0) return `${hours} h ${minutes} min`
      if (minutes > 0) return `${minutes} min ${seconds} s`
      return `${seconds} s`
    }

    function isoDay(date) {
      const pad = (number) => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    }

    /** A local date range ending today and starting `days - 1` days earlier. */
    function presetRange(days) {
      const to = new Date()
      const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - (days - 1))
      return { from: isoDay(from), to: isoDay(to) }
    }

    /**
     * The list opens on pull requests created in the last two days, newest PR
     * number first. Clearing the date filter shows the whole list.
     */
    function defaultPrQuery() {
      const range = presetRange(2)
      return { q: '', sort: 'number-desc', field: 'created', from: range.from, to: range.to }
    }

    /** Cache key for one repository's rendered list under one query. */
    function prCacheKey(targetRepo, query) {
      return JSON.stringify([targetRepo, query.q, query.sort, query.field, query.from, query.to])
    }

    function statCount(value) {
      const number = Number(value)
      return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0
    }

    function ratioLabel(numerator, denominator) {
      return denominator > 0 ? Math.round((numerator / denominator) * 100) : 0
    }

    /** A ranking list: label, count and a bar scaled to the largest entry. */
    function RankList({ entries, toneOf, empty }) {
      const list = Array.isArray(entries) ? entries : []
      const max = list.reduce((top, entry) => Math.max(top, statCount(entry.value)), 0)
      if (list.length === 0) return h('div', { className: 'gcr-rank-empty' }, empty)
      return h(
        'div',
        { className: 'gcr-rank' },
        list.map((entry) => {
          const value = statCount(entry.value)
          return h(
            'div',
            { key: entry.name, className: 'gcr-rank-row', 'data-tone': toneOf ? toneOf(entry) : undefined },
            h('span', { className: 'gcr-rank-label', title: entry.name }, entry.name),
            h('span', { className: 'gcr-rank-value' }, entry.value),
            h('span', { className: 'gcr-rank-track', 'aria-hidden': 'true' },
              h('span', { style: { width: `${max > 0 ? Math.max(6, Math.round((value / max) * 100)) : 0}%` } })),
          )
        }),
      )
    }

    /** Twenty-four thin columns, one per local hour. */
    function HourChart({ t, hours }) {
      const bins = Array.isArray(hours) && hours.length === 24 ? hours : Array.from({ length: 24 }, () => ({ value: 0 }))
      const max = bins.reduce((top, bin) => Math.max(top, statCount(bin.value)), 0)
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'gcr-chart', role: 'img', 'aria-label': t('overview.throughput') },
          bins.map((bin) => h(
            'span',
            { key: bin.label, className: 'gcr-chart-col', 'data-active': statCount(bin.value) > 0 ? 'true' : 'false', title: `${bin.label}:00 · ${statCount(bin.value)}` },
            h('span', { className: 'gcr-chart-bar', style: { height: `${max > 0 ? Math.max(4, Math.round((statCount(bin.value) / max) * 100)) : 0}%` } }),
          )),
        ),
        h(
          'div',
          { className: 'gcr-chart-axis', 'aria-hidden': 'true' },
          h('span', null, '0'), h('span', null, '6'), h('span', null, '12'), h('span', null, '18'), h('span', null, '23'),
        ),
      )
    }

    /**
     * The overview header: one hero strip of outcome figures and three cards
     * (severity mix, category ranking, throughput), plus the latest reviews.
     */
    function Overview({ t, stats, activity, onOpenReview }) {
      const s = stats || {}
      const reviewed = statCount(s.reviewedPrs)
      const findings = statCount(s.findings)
      const published = statCount(s.published)
      const high = statCount(s.highSeverity)
      const failures = statCount(s.failures)
      const severity = Array.isArray(s.severity) && s.severity.length === 4
        ? s.severity
        : [{ label: 'P0', value: 0 }, { label: 'P1', value: 0 }, { label: 'P2', value: 0 }, { label: 'P3', value: 0 }]
      const categories = Array.isArray(s.categories) ? s.categories : []
      const hours = Array.isArray(s.hours) ? s.hours : []
      const hourTotal = hours.reduce((sum, bin) => sum + statCount(bin.value), 0)
      const perThousand = reviewed > 0 && statCount(s.lines) > 0 ? (findings / statCount(s.lines) * 1000).toFixed(1) : '0'
      const hasData = reviewed > 0
      const dotColor = {
        P0: 'var(--dsw-alias-state-error-primary)',
        P1: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 72%, var(--dsw-alias-state-warn-primary))',
        P2: 'var(--dsw-alias-state-warn-primary)',
        P3: 'color-mix(in srgb, var(--dsw-alias-state-idle-primary) 70%, var(--dsw-alias-bg-layer-2))',
      }
      return h(
        'div',
        { className: 'gcr-overview' },
        h(
          'div',
          { className: 'gcr-hero' },
          h(
            'div',
            { className: 'gcr-hero-lead' },
            h('div', { className: 'gcr-hero-lead-value' }, formatCount(reviewed)),
            h('div', { className: 'gcr-hero-lead-label' }, t('overview.hero.label')),
            h('div', { className: 'gcr-hero-lead-sub' }, t('overview.hero.sub', {
              count: formatCount(s.lines), files: formatCount(s.files), repos: formatCount(s.repos),
            })),
          ),
          h(
            'div',
            { className: 'gcr-hero-cell' },
            h('div', { className: 'gcr-hero-cell-value' }, formatCount(findings)),
            h('div', { className: 'gcr-hero-cell-label' }, t('overview.findings')),
            h('div', { className: 'gcr-hero-cell-sub' }, t('overview.findings.sub', { value: reviewed > 0 ? (findings / reviewed).toFixed(1) : '0' })),
          ),
          h(
            'div',
            { className: 'gcr-hero-cell', 'data-tone': 'ok' },
            h('div', { className: 'gcr-hero-cell-value' }, formatCount(published)),
            h('div', { className: 'gcr-hero-cell-label' }, t('overview.published')),
            h('div', { className: 'gcr-hero-cell-sub' }, t('overview.published.sub', { rate: ratioLabel(published, findings) })),
          ),
          h(
            'div',
            { className: 'gcr-hero-cell', 'data-tone': high > 0 ? 'err' : undefined },
            h('div', { className: 'gcr-hero-cell-value' }, formatCount(high)),
            h('div', { className: 'gcr-hero-cell-label' }, t('overview.high')),
            h('div', { className: 'gcr-hero-cell-sub' }, t('overview.high.sub', { rate: ratioLabel(high, findings) })),
          ),
          h(
            'div',
            { className: 'gcr-hero-cell', 'data-tone': 'brand' },
            h('div', { className: 'gcr-hero-cell-value' }, formatDuration(s.durationMs)),
            h('div', { className: 'gcr-hero-cell-label' }, t('overview.duration')),
            h('div', { className: 'gcr-hero-cell-sub' }, t('overview.duration.sub', { value: formatDuration(reviewed > 0 ? Math.round(statCount(s.durationMs) / reviewed) : 0) })),
          ),
        ),
        hasData
          ? h(
            'div',
            { className: 'gcr-overview-grid' },
            h(
              'section',
              { className: 'gcr-card' },
              h('div', { className: 'gcr-card-head' }, h('h3', { className: 'gcr-card-title' }, t('overview.severity')), h('span', { className: 'gcr-card-sub' }, t('overview.severity.sub', { count: formatCount(findings) }))),
              h(
                'div',
                { className: 'gcr-stack', role: 'img', 'aria-label': t('overview.severity') },
                severity.map((entry) => h('span', {
                  key: entry.label,
                  'data-sev': entry.label,
                  style: { width: `${findings > 0 ? (statCount(entry.value) / findings) * 100 : 0}%` },
                })),
              ),
              h(
                'div',
                { className: 'gcr-legend' },
                severity.map((entry) => h(
                  'span',
                  { key: entry.label, className: 'gcr-legend-item' },
                  h('span', { className: 'gcr-legend-dot', style: { background: dotColor[entry.label] } }),
                  entry.label, ' ', h('b', null, formatCount(entry.value)),
                )),
                h('span', { key: 'stale', className: 'gcr-legend-item' }, t('overview.cleanPrs'), ' ', h('b', null, `${ratioLabel(statCount(s.cleanPrs), reviewed)}%`)),
              ),
              failures > 0 ? h('div', { className: 'gcr-legend-item', 'data-tone': 'err', style: { marginTop: 6, color: 'var(--dsw-alias-state-error-primary)' } }, `${t('overview.failures')} ${failures}`) : null,
            ),
            h(
              'section',
              { className: 'gcr-card' },
              h('div', { className: 'gcr-card-head' }, h('h3', { className: 'gcr-card-title' }, t('overview.categories')), h('span', { className: 'gcr-card-sub' }, t('overview.categories.sub', { count: categories.length }))),
              h(RankList, { entries: categories, empty: t('overview.none') }),
            ),
            h(
              'section',
              { className: 'gcr-card' },
              h('div', { className: 'gcr-card-head' }, h('h3', { className: 'gcr-card-title' }, t('overview.throughput')), h('span', { className: 'gcr-card-sub' }, t('overview.throughput.sub', { count: hourTotal, rate: ratioLabel(statCount(s.cleanPrs), reviewed), value: perThousand }))),
              h(HourChart, { t, hours }),
            ),
          )
          : null,
        !hasData
          ? h('div', { className: 'gcr-card gcr-card-empty' }, h('div', { className: 'gcr-card-title' }, t('overview.empty')), h('div', { className: 'gcr-card-sub', style: { marginTop: 2 } }, t('overview.emptyBody')))
          : null,
        (Array.isArray(activity) ? activity : []).length > 0
          ? h(
            'div',
            { className: 'gcr-recent' },
            h('span', { className: 'gcr-recent-title' }, t('overview.activity')),
            h('span', { className: 'gcr-recent-hint' }, t('overview.activityHint')),
            (Array.isArray(activity) ? activity : []).map((item) => h(
              'button',
              {
                key: `${item.repo}#${item.number}`,
                type: 'button',
                className: 'gcr-recent-chip',
                title: `${item.repo} #${item.number} ${item.title}`,
                onClick: () => onOpenReview(item.repo, item.number),
              },
              h('span', { className: 'gcr-recent-number' }, `#${item.number}`),
              h('span', { className: 'gcr-recent-count' }, t('overview.activityCount', { count: formatCount(item.findings) })),
              item.high > 0 ? h('span', { className: 'gcr-recent-high' }, `P0/P1 ${formatCount(item.high)}`) : null,
              h('span', { className: 'gcr-recent-time' }, formatDuration(item.durationMs)),
            )),
          )
          : null,
      )
    }

    function modelNameOf(catalog, provider, model) {
      const group = catalog?.groups?.find((item) => item.id === provider)
      const entry = group?.models?.find((item) => item.id === model)
      return entry ? entry.name : model
    }

    function effortsOf(entry) {
      const efforts = entry?.reasoning?.efforts
      return Array.isArray(efforts) ? efforts.filter((effort) => effort.id !== 'off') : []
    }

    function glyph(path, size) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: path }),
      )
    }

    /**
     * The composer's model seat, rebuilt for this page: a trigger chip that
     * opens a provider-grouped model list with search, an optional reasoning
     * effort pane, and a row that follows the DSH default model.
     */
    function ModelPicker({ t, config, onChanged }) {
      const [open, setOpen] = useState(false)
      const [catalog, setCatalog] = useState(null)
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const [saveError, setSaveError] = useState('')
      const [saving, setSaving] = useState(false)
      const [search, setSearch] = useState('')
      const [drill, setDrill] = useState(null)
      const [position, setPosition] = useState(null)
      const triggerRef = useRef(null)
      const menuRef = useRef(null)
      const searchRef = useRef(null)

      const load = useCallback(async () => {
        setLoading(true)
        setError('')
        try {
          setCatalog(await api(`${API_PREFIX}/models`))
        } catch (failure) {
          setError(failure.message)
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const place = useCallback(() => {
        const trigger = triggerRef.current
        if (trigger === null) return
        const rect = trigger.getBoundingClientRect()
        const width = Math.min(420, window.innerWidth - 24)
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
        const top = Math.min(rect.bottom + 8, Math.max(12, window.innerHeight - 96))
        setPosition({ left, top, minWidth: Math.max(240, Math.ceil(rect.width)) })
      }, [])

      const close = useCallback(() => {
        setOpen(false)
        setDrill(null)
        setSearch('')
        setSaveError('')
      }, [])

      useEffect(() => {
        if (!open) return undefined
        place()
        const onResize = () => place()
        const onPointer = (event) => {
          const target = event.target
          if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return
          close()
        }
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          close()
          if (triggerRef.current !== null) triggerRef.current.focus()
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onResize, true)
        document.addEventListener('mousedown', onPointer)
        document.addEventListener('keydown', onKey)
        const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
        const timer = window.setTimeout(() => {
          if (searchRef.current !== null && !coarse) searchRef.current.focus()
        }, 0)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onResize, true)
          document.removeEventListener('mousedown', onPointer)
          document.removeEventListener('keydown', onKey)
          window.clearTimeout(timer)
        }
      }, [open, place, close])

      const choose = async (selection) => {
        if (saving) return
        setSaving(true)
        setSaveError('')
        try {
          await api(`${API_PREFIX}/model`, { method: 'POST', body: selection })
          await onChanged()
          close()
          if (triggerRef.current !== null) triggerRef.current.focus()
        } catch (failure) {
          setSaveError(failure.message)
        } finally {
          setSaving(false)
        }
      }

      const onMenuKeyDown = (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const root = menuRef.current
        if (root === null) return
        const rows = Array.from(root.querySelectorAll('button.gcr-model-option:not(:disabled)'))
        if (rows.length === 0) return
        event.preventDefault()
        const index = rows.indexOf(document.activeElement)
        const next = event.key === 'ArrowDown'
          ? rows[(index + 1) % rows.length]
          : rows[(index - 1 + rows.length) % rows.length]
        next.focus()
      }

      const current = config?.model || null
      const followsDefault = current === null || current.source === 'default'
      const isSelected = (provider, model) => current !== null && !followsDefault &&
        current.provider === provider && current.model === model
      const entryOf = (provider, model) => catalog?.groups?.find((group) => group.id === provider)?.models?.find((item) => item.id === model) || null
      const currentEntry = current === null ? null : entryOf(current.provider, current.model)
      const effortCaption = current === null
        ? ''
        : currentEntry === null
          ? t('model.unavailable')
          : (currentEntry.reasoning?.efforts || []).find((effort) => effort.id === current.reasoningEffort)?.name || ''
      const triggerLabel = current === null
        ? t('model.select')
        : `${t('model.trigger')}: ${modelNameOf(catalog, current.provider, current.model)}`
      const defaultCaption = catalog?.default
        ? `${modelNameOf(catalog, catalog.default.provider, catalog.default.model)}`
        : ''
      const needle = search.trim().toLowerCase()
      const groups = (catalog?.groups || [])
        .map((group) => ({
          ...group,
          models: group.models.filter((entry) => needle === '' ||
            `${entry.name} ${entry.id} ${entry.description || ''} ${group.name}`.toLowerCase().includes(needle)),
        }))
        .filter((group) => group.models.length > 0)

      const option = (key, name, caption, trailing, onClick) => h(
        'button',
        { key, type: 'button', className: 'gcr-model-option', role: 'menuitem', disabled: saving, onClick },
        h(
          'span',
          { className: 'gcr-model-option-copy' },
          h('span', { className: 'gcr-model-name' }, name),
          caption ? h('span', { className: 'gcr-model-caption' }, caption) : null,
        ),
        trailing,
      )
      const check = h('span', { className: 'gcr-model-check' }, glyph('M5 12.5 10 17l9-10', 14))
      const more = h('span', { className: 'gcr-model-more' }, glyph('m9 6 6 6-6 6', 12))

      let rows = []
      if (drill !== null) {
        const { group, entry } = drill
        const selected = isSelected(group.id, entry.id)
        rows = [
          h(
            'button',
            {
              key: 'back',
              type: 'button',
              className: 'gcr-model-option',
              role: 'menuitem',
              disabled: saving,
              onClick: () => setDrill(null),
            },
            h('span', { className: 'gcr-model-more' }, glyph('m15 6-6 6 6 6', 12)),
            h(
              'span',
              { className: 'gcr-model-option-copy' },
              h('span', { className: 'gcr-model-name' }, t('model.back')),
              h('span', { className: 'gcr-model-caption' }, `${group.name} · ${entry.name}`),
            ),
          ),
          h('div', { key: 'effort-title', className: 'gcr-model-group' }, t('model.effortTitle')),
          option(
            'effort-default',
            t('model.effortDefault'),
            t('model.effortDefaultCaption'),
            selected && !current.reasoningEffort ? check : null,
            () => choose({ provider: group.id, model: entry.id }),
          ),
          ...effortsOf(entry).map((effort) => option(
            `effort-${effort.id}`,
            effort.name,
            effort.description || '',
            selected && current.reasoningEffort === effort.id ? check : null,
            () => choose({ provider: group.id, model: entry.id, reasoningEffort: effort.id }),
          )),
        ]
      } else if (loading && catalog === null) {
        rows = [h('div', { key: 'loading', className: 'gcr-model-status' }, t('model.loading'))]
      } else if (error !== '') {
        rows = [
          h('div', { key: 'error', className: 'gcr-model-error', role: 'alert' }, t('model.error', { message: error })),
          h('button', { key: 'retry', type: 'button', className: 'gcr-model-option', role: 'menuitem', onClick: load }, t('model.retry')),
        ]
      } else {
        rows = [
          option(
            'follow',
            t('model.follow'),
            defaultCaption === '' ? '' : t('model.followCaption', { model: defaultCaption }),
            followsDefault ? check : null,
            () => choose({ followDefault: true }),
          ),
        ]
        for (const group of groups) {
          rows.push(h('div', { key: `group-${group.id}`, className: 'gcr-model-group' }, group.name))
          for (const entry of group.models) {
            const selected = isSelected(group.id, entry.id)
            const caption = selected && current.source === 'plugin' ? t('model.pluginCaption') : (entry.description || '')
            rows.push(option(
              `${group.id}/${entry.id}`,
              entry.name,
              caption,
              selected ? check : (effortsOf(entry).length > 0 ? more : null),
              () => {
                if (effortsOf(entry).length > 0) setDrill({ group, entry })
                else choose({ provider: group.id, model: entry.id })
              },
            ))
          }
        }
        if (groups.length === 0) {
          rows.push(h('div', { key: 'empty', className: 'gcr-model-status' }, (catalog?.groups || []).length === 0 ? t('model.empty') : t('model.noMatch')))
        }
        for (const failure of catalog?.failures || []) {
          rows.push(h('div', { key: `failure-${failure.id}`, className: 'gcr-model-status' }, `${failure.name}: ${failure.message}`))
        }
      }

      const menu = open
        ? h(
          'div',
          {
            className: 'gcr-model-menu',
            role: 'menu',
            'aria-label': t('model.trigger'),
            ref: menuRef,
            onKeyDown: onMenuKeyDown,
            style: position === null
              ? { visibility: 'hidden' }
              : { left: `${position.left}px`, top: `${position.top}px`, minWidth: `${position.minWidth}px` },
          },
          drill === null
            ? h(
              'div',
              { className: 'gcr-model-search' },
              h('input', {
                type: 'search',
                ref: searchRef,
                value: search,
                onChange: (event) => setSearch(event.target.value),
                placeholder: t('model.searchPlaceholder'),
                'aria-label': t('model.searchPlaceholder'),
              }),
            )
            : null,
          saveError !== '' ? h('div', { className: 'gcr-model-error', role: 'alert' }, t('model.saveError', { message: saveError })) : null,
          h('div', { className: 'gcr-model-groups' }, rows),
        )
        : null

      return h(
        'div',
        { className: 'gcr-model' },
        h(
          'button',
          {
            type: 'button',
            className: 'gcr-model-trigger',
            ref: triggerRef,
            'aria-haspopup': 'menu',
            'aria-expanded': open ? 'true' : 'false',
            disabled: saving,
            onClick: () => {
              if (open) close()
              else setOpen(true)
            },
          },
          h('span', { className: 'gcr-model-trigger-label' }, triggerLabel),
          effortCaption !== '' ? h('span', { className: 'gcr-model-trigger-effort' }, effortCaption) : null,
          h('span', { className: 'gcr-model-chevron', 'data-open': open ? 'true' : 'false' }, glyph('m6 9 6 6 6-6', 12)),
        ),
        menu,
      )
    }

    /**
     * Repository selector. The menu is positioned below the trigger and scrolls
     * inside the remaining viewport height, so picking the last repository does
     * not make the next open fly upward the way a native <select> does.
     */
    function RepoPicker({ t, repos, value, onChange }) {
      const [open, setOpen] = useState(false)
      const [position, setPosition] = useState(null)
      const triggerRef = useRef(null)
      const menuRef = useRef(null)
      const list = Array.isArray(repos) ? repos : []

      const place = useCallback(() => {
        const trigger = triggerRef.current
        if (trigger === null) return
        const rect = trigger.getBoundingClientRect()
        const minWidth = Math.min(Math.max(220, Math.ceil(rect.width)), window.innerWidth - 24)
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - minWidth - 12))
        const top = rect.bottom + 6
        const maxHeight = Math.max(120, Math.min(360, window.innerHeight - top - 12))
        setPosition({ left, top, minWidth, maxHeight })
      }, [])

      const close = useCallback((refocus) => {
        setOpen(false)
        if (refocus === true && triggerRef.current !== null) triggerRef.current.focus()
      }, [])

      useEffect(() => {
        if (!open) return undefined
        place()
        const onResize = () => place()
        const onPointer = (event) => {
          const target = event.target
          if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return
          setOpen(false)
        }
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          close(true)
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onResize, true)
        document.addEventListener('mousedown', onPointer)
        document.addEventListener('keydown', onKey)
        const timer = window.setTimeout(() => {
          const menu = menuRef.current
          if (menu === null) return
          const selected = menu.querySelector('button.gcr-repo-option[data-selected="true"]')
          const target = selected || menu.querySelector('button.gcr-repo-option')
          if (target !== null && typeof target.focus === 'function') target.focus()
        }, 0)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onResize, true)
          document.removeEventListener('mousedown', onPointer)
          document.removeEventListener('keydown', onKey)
          window.clearTimeout(timer)
        }
      }, [open, place, close])

      const onMenuKeyDown = (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
        const root = menuRef.current
        if (root === null) return
        const rows = Array.from(root.querySelectorAll('button.gcr-repo-option:not(:disabled)'))
        if (rows.length === 0) return
        event.preventDefault()
        const index = rows.indexOf(document.activeElement)
        let next = 0
        if (event.key === 'ArrowDown') next = (index + 1) % rows.length
        else if (event.key === 'ArrowUp') next = (index - 1 + rows.length) % rows.length
        else if (event.key === 'End') next = rows.length - 1
        rows[next].focus()
      }

      const choose = (next) => {
        setOpen(false)
        if (next !== value) onChange(next)
        if (triggerRef.current !== null) triggerRef.current.focus()
      }

      return h(
        'div',
        { className: 'gcr-repo' },
        h(
          'button',
          {
            type: 'button',
            className: 'gcr-repo-trigger',
            ref: triggerRef,
            'aria-haspopup': 'listbox',
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': t('page.repo'),
            title: t('page.repoHint'),
            onClick: () => setOpen((previous) => !previous),
            onKeyDown: (event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'Enter' && event.key !== ' ') return
              if (open) return
              event.preventDefault()
              setOpen(true)
            },
          },
          h('span', { className: 'gcr-repo-name' }, value === '' ? '—' : value),
          h('span', { className: 'gcr-repo-chevron', 'data-open': open ? 'true' : 'false' }, glyph('m6 9 6 6 6-6', 12)),
        ),
        open
          ? h(
            'div',
            {
              className: 'gcr-repo-menu',
              role: 'listbox',
              'aria-label': t('page.repo'),
              ref: menuRef,
              onKeyDown: onMenuKeyDown,
              style: position === null
                ? { visibility: 'hidden' }
                : { left: `${position.left}px`, top: `${position.top}px`, minWidth: `${position.minWidth}px`, maxHeight: `${position.maxHeight}px` },
            },
            list.length === 0
              ? h('div', { className: 'gcr-model-status' }, '—')
              : list.map((item) => h(
                'button',
                {
                  key: item,
                  type: 'button',
                  className: 'gcr-repo-option',
                  role: 'option',
                  'data-selected': item === value ? 'true' : 'false',
                  'aria-selected': item === value ? 'true' : 'false',
                  onClick: () => choose(item),
                },
                h('span', { className: 'gcr-repo-check', 'aria-hidden': 'true' }, item === value ? glyph('M5 12.5 10 17l9-10', 14) : null),
                h('span', { className: 'gcr-repo-option-name' }, item),
              )),
          )
          : null,
      )
    }

    /**
     * Review-skill selector for the header. It lists the skills imported into
     * the plugin's own library; switching saves the choice so the next review
     * (and each recorded capability) uses that skill.
     */
    function SkillPicker({ t, items, value, disabled, saving, onSelect }) {
      const [open, setOpen] = useState(false)
      const [position, setPosition] = useState(null)
      const triggerRef = useRef(null)
      const menuRef = useRef(null)
      const list = Array.isArray(items) ? items : []
      const current = list.find((item) => item.name === value) || null
      const label = current !== null ? current.name : t('skill.none')

      const place = useCallback(() => {
        const trigger = triggerRef.current
        if (trigger === null) return
        const rect = trigger.getBoundingClientRect()
        const minWidth = Math.min(Math.max(200, Math.ceil(rect.width)), window.innerWidth - 24)
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - minWidth - 12))
        const top = rect.bottom + 6
        const maxHeight = Math.max(100, Math.min(320, window.innerHeight - top - 12))
        setPosition({ left, top, minWidth, maxHeight })
      }, [])

      const close = useCallback((refocus) => {
        setOpen(false)
        if (refocus === true && triggerRef.current !== null) triggerRef.current.focus()
      }, [])

      useEffect(() => {
        if (!open) return undefined
        place()
        const onResize = () => place()
        const onPointer = (event) => {
          const target = event.target
          if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return
          setOpen(false)
        }
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          close(true)
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onResize, true)
        document.addEventListener('mousedown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onResize, true)
          document.removeEventListener('mousedown', onPointer)
          document.removeEventListener('keydown', onKey)
        }
      }, [open, place, close])

      const onMenuKeyDown = (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
        const root = menuRef.current
        if (root === null) return
        const rows = Array.from(root.querySelectorAll('button.gcr-skill-option:not(:disabled)'))
        if (rows.length === 0) return
        event.preventDefault()
        const index = rows.indexOf(document.activeElement)
        let next = 0
        if (event.key === 'ArrowDown') next = (index + 1) % rows.length
        else if (event.key === 'ArrowUp') next = (index - 1 + rows.length) % rows.length
        else if (event.key === 'End') next = rows.length - 1
        rows[next].focus()
      }

      const choose = (name) => {
        setOpen(false)
        if (name !== value) onSelect(name)
        if (triggerRef.current !== null) triggerRef.current.focus()
      }

      const unavailable = disabled || list.length === 0

      return h(
        'div',
        { className: 'gcr-skill-picker' },
        h(
          'button',
          {
            type: 'button',
            className: 'gcr-skill-trigger',
            ref: triggerRef,
            'aria-haspopup': 'listbox',
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': t('skill.select'),
            title: list.length === 0 ? t('skill.noneHint') : t('skill.hint'),
            disabled: unavailable,
            onClick: () => setOpen((previous) => !previous),
          },
          h('span', { className: 'gcr-skill-trigger-label' }, t('skill.trigger')),
          h('span', { className: 'gcr-skill-trigger-value' }, saving ? '…' : label),
          h('span', { className: 'gcr-skill-chevron', 'data-open': open ? 'true' : 'false' }, glyph('m6 9 6 6 6-6', 12)),
        ),
        open
          ? h(
            'div',
            {
              className: 'gcr-skill-menu',
              role: 'listbox',
              'aria-label': t('skill.select'),
              ref: menuRef,
              onKeyDown: onMenuKeyDown,
              style: position === null
                ? { visibility: 'hidden' }
                : { left: `${position.left}px`, top: `${position.top}px`, minWidth: `${position.minWidth}px`, maxHeight: `${position.maxHeight}px` },
            },
            list.map((item) => h(
              'button',
              {
                key: item.name,
                type: 'button',
                className: 'gcr-skill-option',
                role: 'option',
                'data-selected': item.name === value ? 'true' : 'false',
                'aria-selected': item.name === value ? 'true' : 'false',
                onClick: () => choose(item.name),
              },
              h('span', { className: 'gcr-skill-option-check', 'aria-hidden': 'true' }, item.name === value ? glyph('M5 12.5 10 17l9-10', 14) : null),
              h('span', { className: 'gcr-skill-option-name', title: item.description || item.name }, item.name),
            )),
          )
          : null,
      )
    }

    function defaultCommentBody(finding) {
      const title = String(finding.title || '').replace(/^【[^】]*】\s*/, '').trim()
      const description = String(finding.description || '').replace(/^问题描述[：:]\s*/, '').trim()
      const suggestion = String(finding.suggestion || '').replace(/^建议[：:]\s*/, '').trim()
      return `【${finding.category}】${title}\n\n问题描述：${description}\n\n建议：${suggestion}`
    }

    async function api(path, options = {}) {
      const init = {
        method: options.method || 'GET',
        credentials: 'same-origin',
        headers: {},
      }
      if (options.body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(options.body)
      }
      let response
      try {
        response = await fetch(path, init)
      } catch (error) {
        const failure = new Error('无法连接 DSH 主机')
        failure.code = 'network'
        failure.data = null
        throw failure
      }
      const text = await response.text()
      let data = null
      if (text !== '') {
        try {
          data = JSON.parse(text)
        } catch {
          data = null
        }
      }
      if (!response.ok) {
        const info = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : {}
        const failure = new Error(typeof info.message === 'string' && info.message !== ''
          ? info.message
          : `HTTP ${response.status}`)
        failure.code = typeof info.code === 'string' ? info.code : 'http-error'
        failure.status = response.status
        failure.data = info
        throw failure
      }
      return data
    }

    function Loader({ t, label }) {
      return h(
        'span',
        { className: 'gcr-loader', role: 'status', 'aria-live': 'polite' },
        h('span', { className: 'gcr-loader-dot', 'aria-hidden': 'true' }),
        h('span', null, label || t('page.loading')),
      )
    }

    function Banner({ t, tone, title, text, action, ...rest }) {
      return h(
        'div',
        { className: `gcr-banner${tone ? ` gcr-banner--${tone}` : ''}`, role: tone === 'err' ? 'alert' : 'status', style: rest.style },
        h(
          'div',
          { className: 'gcr-banner-body' },
          h('div', { className: 'gcr-banner-title' }, title),
          text ? h('div', { className: 'gcr-banner-text' }, text) : null,
        ),
        action || null,
      )
    }

    /**
     * Escape closes, Tab stays inside, and focus returns to the opener when the
     * dialog unmounts. `busy` blocks closing while a write is in flight.
     */
    function useDialog(onClose, busy) {
      const dialogRef = useRef(null)
      const onCloseRef = useRef(onClose)
      const busyRef = useRef(busy)
      useEffect(() => {
        onCloseRef.current = onClose
      }, [onClose])
      useEffect(() => {
        busyRef.current = busy
      }, [busy])
      useEffect(() => {
        const previous = typeof document === 'undefined' ? null : document.activeElement
        const selector = 'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (!busyRef.current) {
              event.preventDefault()
              onCloseRef.current()
            }
            return
          }
          if (event.key !== 'Tab') return
          const dialog = dialogRef.current
          if (dialog === null) return
          const items = Array.from(dialog.querySelectorAll(selector)).filter((item) => !item.hasAttribute('disabled'))
          if (items.length === 0) {
            event.preventDefault()
            return
          }
          const first = items[0]
          const last = items[items.length - 1]
          const inside = dialog.contains(document.activeElement)
          if (event.shiftKey) {
            if (!inside || document.activeElement === first) {
              event.preventDefault()
              last.focus()
            }
          } else if (!inside || document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
          if (previous !== null && typeof previous.focus === 'function') previous.focus()
        }
      }, [])
      return dialogRef
    }

    function PublishModal({ t, repo, number, finding, merged, onClose, onSuccess, onReload }) {
      const [body, setBody] = useState(() => (
        typeof finding.attemptBody === 'string' && finding.attemptBody.trim() !== ''
          ? finding.attemptBody
          : defaultCommentBody(finding)
      ))
      const [submitting, setSubmitting] = useState(false)
      const [errors, setErrors] = useState([])
      const [duplicate, setDuplicate] = useState([])
      const [generalError, setGeneralError] = useState('')
      const [reloadNeeded, setReloadNeeded] = useState(false)
      const [errorCode, setErrorCode] = useState('')
      const dialogRef = useDialog(onClose, submitting)

      async function submit(force) {
        if (submitting) return
        setSubmitting(true)
        setErrors([])
        setDuplicate([])
        setGeneralError('')
        setReloadNeeded(false)
        setErrorCode('')
        try {
          const data = await api(`${API_PREFIX}/publish`, {
            method: 'POST',
            body: { repo, number, findingId: finding.id, body, force: force === true },
          })
          onSuccess(data.finding, data)
        } catch (error) {
          const info = error.data || {}
          if (error.code === 'invalid-body' && Array.isArray(info.errors)) {
            setErrors(info.errors)
          } else if (error.code === 'duplicate' && Array.isArray(info.matches)) {
            setDuplicate(info.matches)
            setGeneralError(error.message)
          } else {
            setGeneralError(error.message)
            const unknownOutcome = error.code === 'unknown' || error.code === 'network' || (Number.isInteger(error.status) && error.status >= 500)
            setErrorCode(unknownOutcome ? 'unknown' : error.code)
            if (error.code === 'pr-merged' || error.code === 'pr-closed') {
              // The host recorded the new state; refresh so the page shows it.
              if (typeof onReload === 'function') onReload()
            }
            if (unknownOutcome || error.code === 'stale' || error.code === 'already-published') {
              setReloadNeeded(true)
              if (unknownOutcome && typeof onReload === 'function') onReload()
            }
          }
        } finally {
          setSubmitting(false)
        }
      }

      const errorTitle = errorCode === 'unknown'
        ? t('modal.unknownTitle')
        : errorCode === 'stale'
          ? t('modal.staleTitle')
          : errorCode === 'already-published'
            ? t('modal.alreadyPublishedTitle')
            : t('modal.errorPrefix')

      return h(
        'div',
        { className: 'gcr-modal-backdrop', role: 'presentation' },
        h(
          'div',
          {
            className: 'gcr-modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('modal.title'),
            ref: dialogRef,
          },
          h(
            'div',
            { className: 'gcr-modal-head' },
            h(
              'div',
              null,
              h('h2', null, t('modal.title')),
              h('div', { className: 'gcr-modal-target' }, t('modal.target', { path: finding.path, line: finding.line })),
            ),
            h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: onClose, disabled: submitting }, t('modal.close')),
          ),
          h(
            'div',
            { className: 'gcr-modal-finding' },
            h(
              'div',
              { className: 'gcr-chips' },
              h('span', { className: 'gcr-chip' }, finding.category),
              h('span', { className: `gcr-sev gcr-sev--${String(finding.severity || 'P2').toLowerCase()}` }, finding.severity || 'P2'),
            ),
            h('div', { className: 'gcr-finding-title' }, finding.title),
            typeof finding.snippet === 'string' && finding.snippet !== ''
              ? h('pre', { className: 'gcr-snippet', 'aria-label': t('finding.snippet') }, finding.snippet)
              : null,
          ),
          merged
            ? h('div', { className: 'gcr-modal-error', role: 'alert' }, h('div', { className: 'gcr-modal-hint' }, t('detail.merged')))
            : null,
          h('p', { className: 'gcr-modal-hint' }, t('modal.hint')),
          h('p', { className: 'gcr-modal-hint' }, t('modal.plainHint')),
          h('textarea', {
            value: body,
            onChange: (event) => setBody(event.target.value),
            rows: 14,
            spellCheck: false,
            autoFocus: true,
            'aria-label': t('modal.title'),
            disabled: submitting,
          }),
          errors.length > 0
            ? h(
              'div',
              { className: 'gcr-modal-error', role: 'alert' },
              h('div', { className: 'gcr-modal-error-title' }, t('modal.errorsTitle')),
              h('ul', null, errors.map((item, index) => h('li', { key: index }, item))),
            )
            : null,
          duplicate.length > 0
            ? h(
              'div',
              { className: 'gcr-modal-dupe', role: 'alert' },
              h('div', { className: 'gcr-modal-dupe-title' }, t('modal.duplicateTitle')),
              h('ul', null, duplicate.map((item, index) => h('li', { key: index },
                `${item.path || finding.path}:${item.line || finding.line}${item.resolved ? '（已解决）' : ''} ${item.bodyPreview || ''}`))),
              h('p', { className: 'gcr-modal-hint' }, t('modal.duplicateBody')),
            )
            : null,
          generalError !== '' && duplicate.length === 0
            ? h(
              'div',
              { className: 'gcr-modal-error', role: 'alert' },
              h('div', { className: 'gcr-modal-error-title' }, errorTitle),
              errorCode === 'unknown'
                ? h(React.Fragment, null,
                  h('div', { className: 'gcr-modal-hint' }, t('modal.unknownBody')),
                  generalError !== '' ? h('div', { className: 'gcr-modal-hint' }, generalError) : null)
                : h('div', { className: 'gcr-modal-hint' }, generalError),
            )
            : null,
          h(
            'div',
            { className: 'gcr-modal-actions' },
            reloadNeeded
              ? h('button', {
                type: 'button',
                className: 'gcr-btn',
                onClick: () => {
                  onReload()
                  onClose()
                },
              }, t('modal.reload'))
              : null,
            duplicate.length > 0
              ? h('button', {
                type: 'button',
                className: 'gcr-btn',
                disabled: submitting,
                onClick: () => submit(true),
              }, t('modal.duplicateForce'))
              : null,
            h('button', {
              type: 'button',
              className: 'gcr-btn gcr-btn--primary',
              disabled: submitting || merged || body.trim() === '',
              onClick: () => submit(false),
            }, submitting ? t('modal.submitting') : t('modal.confirm')),
          ),
        ),
      )
    }

    /** Confirm and post /lgtm ordinary PR comments, then show per-PR results. */
    function LgtmModal({ t, repo, numbers, onClose, onDone }) {
      const [submitting, setSubmitting] = useState(false)
      const [results, setResults] = useState(null)
      const [error, setError] = useState('')
      const dialogRef = useDialog(onClose, submitting)
      const list = Array.isArray(numbers) ? numbers : []
      const numbersKey = list.join(',')

      // A new target starts a fresh confirmation; this also keeps the dialog
      // correct if the component stays mounted while the target changes.
      useEffect(() => {
        setResults(null)
        setError('')
        setSubmitting(false)
      }, [repo, numbersKey])

      const summary = (items) => {
        const count = (status) => items.filter((item) => item.status === status).length
        return t('lgtm.summary', { posted: count('posted'), already: count('already'), skipped: count('skipped'), failed: count('error') })
      }
      const resultText = (item) => {
        if (item.status === 'posted') return t('lgtm.result.posted')
        if (item.status === 'already') return t('lgtm.result.already')
        if (item.status === 'skipped') return t('lgtm.result.skipped', { reason: item.reason || '' })
        return t('lgtm.result.error', { message: item.message || '' })
      }
      async function submit() {
        if (submitting) return
        setSubmitting(true)
        setError('')
        try {
          const data = await api(`${API_PREFIX}/lgtm`, { method: 'POST', body: { repo, numbers: list } })
          const items = Array.isArray(data.results) ? data.results : []
          setResults(items)
          if (typeof onDone === 'function') onDone(data)
        } catch (failure) {
          setError(t('lgtm.error', { message: failure.message }))
        } finally {
          setSubmitting(false)
        }
      }

      return h(
        'div',
        { className: 'gcr-modal-backdrop', role: 'presentation' },
        h(
          'div',
          { className: 'gcr-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('lgtm.title'), ref: dialogRef },
          h(
            'div',
            { className: 'gcr-modal-head' },
            h(
              'div',
              null,
              h('h2', null, t('lgtm.title')),
              h('div', { className: 'gcr-modal-target' }, t('lgtm.target', { repo, numbers: list.map((number) => `#${number}`).join('、') })),
            ),
            h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: onClose, disabled: submitting }, t('lgtm.close')),
          ),
          results === null
            ? h(
              React.Fragment,
              null,
              h('p', { className: 'gcr-modal-hint' }, t('lgtm.hint')),
              h('p', { className: 'gcr-modal-hint' }, t('lgtm.alreadyHint')),
              h('ul', { className: 'gcr-lgtm-list' }, list.map((number) => h(
                'li',
                { key: number, className: 'gcr-lgtm-row' },
                h('span', { className: 'gcr-lgtm-number' }, `#${number}`),
              ))),
              error !== ''
                ? h('div', { className: 'gcr-modal-error', role: 'alert' }, h('div', { className: 'gcr-modal-error-title' }, error))
                : null,
              h(
                'div',
                { className: 'gcr-modal-actions' },
                h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: onClose, disabled: submitting }, t('lgtm.cancel')),
                h('button', {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                  onClick: submit,
                  disabled: submitting || list.length === 0,
                }, submitting ? t('lgtm.submitting') : t('lgtm.confirm')),
              ),
            )
            : h(
              React.Fragment,
              null,
              h('p', { className: 'gcr-modal-hint' }, summary(results)),
              h('ul', { className: 'gcr-lgtm-list' }, results.map((item) => h(
                'li',
                { key: item.number, className: 'gcr-lgtm-row', 'data-status': item.status },
                h('span', { className: 'gcr-lgtm-number' }, `#${item.number}`),
                h('span', { className: 'gcr-lgtm-status' }, resultText(item)),
              ))),
              h(
                'div',
                { className: 'gcr-modal-actions' },
                h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: onClose }, t('lgtm.done')),
              ),
            ),
        ),
      )
    }

    /** Repositories and the GitCode token, for a fresh install without a shell. */
    function SettingsModal({ t, config, onClose, onChanged }) {
      const [repos, setRepos] = useState(() => (Array.isArray(config?.repos) ? config.repos : []))
      const [newRepo, setNewRepo] = useState('')
      const [tokenDraft, setTokenDraft] = useState('')
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [message, setMessage] = useState('')
      const dialogRef = useDialog(onClose, busy !== '')
      const token = config?.token || { present: false }
      const canSaveRepos = config?.canSaveRepos === true
      const skillsInfo = config?.skills !== null && typeof config?.skills === 'object'
        ? config.skills
        : { root: '', items: [], error: null }
      const skillItems = Array.isArray(skillsInfo.items) ? skillsInfo.items : []
      const skillRoot = typeof skillsInfo.root === 'string' && skillsInfo.root !== '' ? skillsInfo.root : (typeof config?.stateDir === 'string' ? `${config.stateDir}/skills` : '')
      const capability = config?.capability !== null && typeof config?.capability === 'object' ? config.capability : null
      const activeCapabilityName = capability !== null && capability.source === 'skill'
        ? capability.name
        : capability !== null && capability.source === 'builtin'
          ? t('settings.capabilityBuiltin')
          : '—'
      const addRepo = () => {
        const value = newRepo.trim()
        if (!/^[^/\s]+\/[^/\s]+$/.test(value)) {
          setError(t('settings.repoInvalid'))
          return
        }
        if (repos.includes(value)) {
          setNewRepo('')
          return
        }
        setRepos([...repos, value])
        setNewRepo('')
        setError('')
      }
      const run = async (kind, request, success) => {
        if (busy !== '') return
        setBusy(kind)
        setError('')
        setMessage('')
        try {
          await request()
          await onChanged()
          setMessage(success)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }
      const importSkill = async () => {
        if (busy !== '') return
        setBusy('import')
        setError('')
        setMessage('')
        try {
          const data = await api(`${API_PREFIX}/skills/import`, { method: 'POST', body: {} })
          if (data !== null && data !== undefined && data.cancelled === true) {
            setMessage(t('settings.importCancelled'))
            return
          }
          const names = Array.isArray(data?.imported) ? data.imported.map((item) => item.name).join('、') : ''
          await onChanged()
          setMessage(t('settings.imported', { names }))
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }
      const removeSkill = (name) => run(
        'remove',
        () => api(`${API_PREFIX}/skills/remove`, { method: 'POST', body: { name } }),
        t('settings.skillRemoved', { name }),
      )
      const tokenLine = token.present
        ? t('settings.tokenSet', { source: token.source || '—', masked: token.masked ? `，${token.masked}` : '' })
        : t('settings.tokenMissing')
      return h(
        'div',
        { className: 'gcr-modal-backdrop', role: 'presentation' },
        h(
          'div',
          { className: 'gcr-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('settings.title'), ref: dialogRef },
          h(
            'div',
            { className: 'gcr-modal-head' },
            h('h2', null, t('settings.title')),
            h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: onClose, disabled: busy !== '' }, t('settings.close')),
          ),
          h(
            'section',
            { className: 'gcr-settings-block' },
            h('h3', { className: 'gcr-card-title' }, t('settings.repos')),
            h(
              'div',
              { className: 'gcr-settings-repos' },
              repos.length === 0 ? h('span', { className: 'gcr-muted' }, t('settings.reposEmpty')) : null,
              repos.map((item) => h(
                'span',
                { key: item, className: 'gcr-settings-repo' },
                item,
                h('button', {
                  type: 'button',
                  className: 'gcr-settings-remove',
                  'aria-label': `${t('settings.remove')} ${item}`,
                  disabled: busy !== '',
                  onClick: () => setRepos(repos.filter((value) => value !== item)),
                }, '×'),
              )),
            ),
            h(
              'div',
              { className: 'gcr-settings-row' },
              h('input', {
                type: 'text',
                className: 'gcr-settings-input',
                value: newRepo,
                onChange: (event) => setNewRepo(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    addRepo()
                  }
                },
                placeholder: t('settings.repoPlaceholder'),
                'aria-label': t('settings.repoPlaceholder'),
                disabled: busy !== '',
              }),
              h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: addRepo, disabled: busy !== '' }, t('settings.add')),
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                disabled: busy !== '' || !canSaveRepos || repos.length === 0,
                onClick: () => run('repos', () => api(`${API_PREFIX}/settings`, { method: 'POST', body: { repos } }), t('settings.saved')),
              }, busy === 'repos' ? t('settings.saving') : t('settings.saveRepos')),
            ),
            h('p', { className: 'gcr-modal-hint' }, canSaveRepos ? t('settings.reposHint') : t('settings.reposReadonly')),
          ),
          h(
            'section',
            { className: 'gcr-settings-block' },
            h('h3', { className: 'gcr-card-title' }, t('settings.skills')),
            h('p', { className: 'gcr-modal-hint' }, t('settings.skillsHint', { dir: skillRoot })),
            skillsInfo.error
              ? h('p', { className: 'gcr-modal-hint' }, t('settings.skillLibraryError', { message: skillsInfo.error }))
              : null,
            skillItems.length === 0
              ? h('p', { className: 'gcr-modal-hint' }, t('settings.skillsEmpty'))
              : h(
                'div',
                { className: 'gcr-skill-list' },
                skillItems.map((item) => h(
                  'div',
                  { key: item.name, className: 'gcr-skill-row' },
                  h(
                    'div',
                    { className: 'gcr-skill-copy' },
                    h('span', { className: 'gcr-skill-name' }, item.name),
                    typeof item.description === 'string' && item.description !== ''
                      ? h('span', { className: 'gcr-skill-desc', title: item.description }, item.description)
                      : null,
                  ),
                  h('button', {
                    type: 'button',
                    className: 'gcr-btn gcr-btn--small',
                    disabled: busy !== '',
                    onClick: () => removeSkill(item.name),
                  }, busy === 'remove' ? t('settings.saving') : t('settings.remove')),
                )),
              ),
            h(
              'div',
              { className: 'gcr-settings-row' },
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                disabled: busy !== '',
                onClick: importSkill,
              }, busy === 'import' ? t('settings.importing') : t('settings.importSkill')),
            ),
            h('p', { className: 'gcr-modal-hint' }, t('settings.skillsHowto')),
            h('p', { className: 'gcr-modal-hint' }, t('settings.activeCapability', { name: activeCapabilityName })),
            capability !== null && capability.fallbackReason
              ? h('p', { className: 'gcr-modal-hint' }, t('settings.capabilityFallback', { reason: capability.fallbackReason }))
              : null,
            h('p', { className: 'gcr-modal-hint' }, t('settings.capabilityHint')),
          ),
          h(
            'section',
            { className: 'gcr-settings-block' },
            h('h3', { className: 'gcr-card-title' }, t('settings.token')),
            h('p', { className: `gcr-settings-token${token.present ? ' is-set' : ''}` }, tokenLine),
            token.managed !== true
              ? h('p', { className: 'gcr-modal-hint' }, t('settings.tokenUnmanaged'))
              : token.writable !== true
                ? h('p', { className: 'gcr-modal-hint' }, t('settings.tokenReadonly'))
                : null,
            h(
              'div',
              { className: 'gcr-settings-row' },
              h('input', {
                type: 'password',
                className: 'gcr-settings-input',
                value: tokenDraft,
                onChange: (event) => setTokenDraft(event.target.value),
                placeholder: t('settings.tokenPlaceholder'),
                'aria-label': t('settings.tokenPlaceholder'),
                autoComplete: 'off',
                disabled: busy !== '' || token.managed !== true || token.writable !== true,
              }),
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                disabled: busy !== '' || tokenDraft.trim() === '' || token.managed !== true || token.writable !== true,
                onClick: () => run('token', async () => {
                  await api(`${API_PREFIX}/token`, { method: 'POST', body: { token: tokenDraft } })
                  setTokenDraft('')
                }, t('settings.tokenSaved')),
              }, busy === 'token' ? t('settings.saving') : t('settings.saveToken')),
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--small',
                disabled: busy !== '' || token.managed !== true || token.writable !== true || token.source === null,
                onClick: () => run('clear', () => api(`${API_PREFIX}/token`, { method: 'POST', body: { clear: true } }), t('settings.tokenCleared')),
              }, t('settings.clearToken')),
            ),
            h('p', { className: 'gcr-modal-hint' }, t('settings.tokenHint')),
          ),
          error !== '' ? h('div', { className: 'gcr-modal-error', role: 'alert' }, h('div', { className: 'gcr-modal-hint' }, error)) : null,
          message !== '' ? h('div', { className: 'gcr-notice', role: 'status' }, message) : null,
        ),
      )
    }

    function FindingCard({ t, repo, number, index, finding, stale, running, merged, onUpdate, onRejected, onPublish }) {
      const [open, setOpen] = useState(false)
      const [draft, setDraft] = useState('')
      const [asking, setAsking] = useState(false)
      const [askError, setAskError] = useState('')
      const [rejectOpen, setRejectOpen] = useState(false)
      const [rejectReason, setRejectReason] = useState('')
      const [rejecting, setRejecting] = useState(false)
      const [rejectError, setRejectError] = useState('')
      const questionButtonRef = useRef(null)
      const published = finding.status === 'published'
      const rejected = finding.status === 'rejected'
      const uncertain = finding.status === 'posting' || finding.status === 'unknown'
      const questions = Array.isArray(finding.questions) ? finding.questions : []
      const thread = questions.length > 0

      async function ask() {
        const question = draft.trim()
        if (question === '' || asking || running) return
        setAsking(true)
        setAskError('')
        try {
          const data = await api(`${API_PREFIX}/question`, {
            method: 'POST',
            body: { repo, number, findingId: finding.id, question },
          })
          onUpdate(data.finding)
          setDraft('')
          setOpen(false)
          if (questionButtonRef.current !== null) questionButtonRef.current.focus()
        } catch (error) {
          setAskError(`${t('finding.askError')}：${error.message}`)
        } finally {
          setAsking(false)
        }
      }

      async function changeReject(nextRejected, reason) {
        if (rejecting || running) return
        setRejecting(true)
        setRejectError('')
        try {
          const data = await api(`${API_PREFIX}/reject`, {
            method: 'POST',
            body: { repo, number, findingId: finding.id, rejected: nextRejected, reason: reason || '' },
          })
          if (typeof onRejected === 'function') onRejected(data.finding)
          else onUpdate(data.finding)
          setRejectOpen(false)
          setRejectReason('')
        } catch (error) {
          setRejectError(`${t('finding.rejectError')}：${error.message}`)
        } finally {
          setRejecting(false)
        }
      }

      const publishLabel = rejected
        ? t('finding.rejected')
        : published
          ? (finding.noteId !== null && finding.noteId !== undefined
            ? t('finding.published', { id: finding.noteId })
            : t('finding.publishedNoId'))
          : merged
            ? t('finding.merged')
            : running
              ? t('finding.reviewRunning')
              : stale
                ? t('finding.stalePublish')
                : uncertain
                  ? t('finding.retryPublish')
                  : t('finding.publish')
      const rejectDisabled = rejecting || running || (rejected ? false : (published || uncertain || asking))
      const rejectTitle = rejected
        ? t('finding.restore')
        : published
          ? t('finding.published')
          : uncertain
            ? t('finding.unknown')
            : t('finding.rejectTitle')
      const showComposer = open || thread

      return h(
        'article',
        { className: 'gcr-finding', 'data-status': finding.status, 'data-rejected': rejected ? 'true' : 'false' },
        h(
          'div',
          { className: 'gcr-finding-head' },
          h('span', { className: `gcr-sev gcr-sev--${String(finding.severity || 'P2').toLowerCase()}` }, finding.severity || 'P2'),
          h('span', { className: 'gcr-chip' }, finding.category),
          h('span', { className: 'gcr-finding-anchor' }, `${finding.path}:${finding.line}`),
        ),
        h('div', { className: 'gcr-finding-title' }, finding.title),
        typeof finding.snippet === 'string' && finding.snippet !== ''
          ? h(
            'div',
            { className: 'gcr-finding-section' },
            h('p', { className: 'gcr-finding-label' }, t('finding.snippet')),
            h('pre', { className: 'gcr-snippet', 'aria-label': t('finding.snippet') }, finding.snippet),
          )
          : null,
        h(
          'div',
          { className: 'gcr-finding-section' },
          h('p', { className: 'gcr-finding-label' }, t('finding.description')),
          h('p', { className: 'gcr-finding-text' }, finding.description),
        ),
        h(
          'div',
          { className: 'gcr-finding-section' },
          h('p', { className: 'gcr-finding-label' }, t('finding.suggestion')),
          h('p', { className: 'gcr-finding-text' }, finding.suggestion),
        ),
        finding.anchorNote ? h('div', { className: 'gcr-finding-anchor' }, finding.anchorNote) : null,
        uncertain ? h('div', { className: 'gcr-finding-status', 'data-tone': 'warn' }, t('finding.unknown')) : null,
        rejected
          ? h(
            'div',
            { className: 'gcr-finding-status', 'data-tone': 'warn' },
            h('div', null, t('finding.rejectedNote')),
            typeof finding.rejectionReason === 'string' && finding.rejectionReason.trim() !== ''
              ? h('div', null, t('finding.rejectedReason', { reason: finding.rejectionReason }))
              : null,
          )
          : null,
        h(
          'div',
          { className: 'gcr-finding-actions' },
          thread
            ? null
            : h('button', {
              type: 'button',
              ref: questionButtonRef,
              className: 'gcr-btn gcr-btn--small',
              'aria-expanded': open ? 'true' : 'false',
              disabled: asking || running,
              onClick: () => {
                setOpen((value) => !value)
                setAskError('')
              },
            }, t('finding.question')),
          h('button', {
            type: 'button',
            className: rejected ? 'gcr-btn gcr-btn--small' : 'gcr-btn gcr-btn--danger gcr-btn--small',
            disabled: rejectDisabled,
            title: rejectTitle,
            onClick: () => {
              if (rejected) {
                setRejectOpen(false)
                changeReject(false, '')
                return
              }
              setRejectOpen((value) => !value)
              setRejectError('')
              setRejectReason('')
            },
          }, rejecting ? t('finding.rejecting') : rejected ? t('finding.restore') : t('finding.reject')),
          h('button', {
            type: 'button',
            className: 'gcr-btn gcr-btn--primary gcr-btn--small',
            disabled: published || asking || stale || running || merged || rejected,
            title: rejected ? t('finding.rejectedPublishTip') : merged ? t('detail.merged') : stale ? t('detail.stale') : undefined,
            onClick: () => onPublish(finding),
          }, publishLabel),
        ),
        rejectOpen && !rejected
          ? h(
            'div',
            { className: 'gcr-finding-question gcr-reject-form' },
            h('p', { className: 'gcr-finding-label' }, t('finding.rejectReasonLabel')),
            h('textarea', {
              value: rejectReason,
              onChange: (event) => setRejectReason(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault()
                  if (!rejecting) changeReject(true, rejectReason.trim())
                }
                if (event.key === 'Escape' && !rejecting) {
                  event.preventDefault()
                  setRejectOpen(false)
                  setRejectError('')
                  setRejectReason('')
                }
              },
              placeholder: t('finding.rejectPlaceholder'),
              rows: 2,
              disabled: rejecting,
              autoFocus: true,
              'aria-label': t('finding.rejectReasonLabel'),
            }),
            rejectError !== '' ? h('div', { className: 'gcr-error-text', role: 'alert' }, rejectError) : null,
            h(
              'div',
              { className: 'gcr-finding-question-actions' },
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--danger gcr-btn--small',
                disabled: rejecting,
                onClick: () => changeReject(true, rejectReason.trim()),
              }, rejecting ? t('finding.rejecting') : t('finding.rejectConfirm')),
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--small',
                disabled: rejecting,
                onClick: () => {
                  setRejectOpen(false)
                  setRejectError('')
                  setRejectReason('')
                },
              }, t('finding.rejectCancel')),
            ),
          )
          : null,
        h(
          'div',
          { className: 'gcr-thread' },
          thread
            ? h('div', { className: 'gcr-thread-title' }, t('finding.threadTitle'))
            : null,
          questions.map((item, turn) => h(
            'div',
            { className: 'gcr-qa gcr-qa--turn', key: item.id || turn },
            h('div', { className: 'gcr-qa-turn-head' }, t('finding.threadTurn', { index: turn + 1 })),
            h(
              'div',
              { className: 'gcr-qa-row' },
              h('div', { className: 'gcr-qa-label' }, t('finding.asked')),
              h('p', { className: 'gcr-qa-text' }, item.question),
            ),
            h(
              'div',
              { className: 'gcr-qa-row gcr-qa--answer' },
              h('div', { className: 'gcr-qa-label' }, t('finding.answer')),
              h('p', { className: 'gcr-qa-text' }, item.answer),
            ),
          )),
          showComposer
            ? h(
              'div',
              { className: 'gcr-finding-question' },
              h('textarea', {
                value: draft,
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Escape' && !asking) {
                    event.preventDefault()
                    setOpen(false)
                    setAskError('')
                    if (questionButtonRef.current !== null) questionButtonRef.current.focus()
                    return
                  }
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault()
                    ask()
                  }
                },
                placeholder: thread ? t('finding.followUpPlaceholder') : t('finding.askPlaceholder'),
                rows: 2,
                disabled: asking || running,
                autoFocus: open && !thread,
                'aria-label': thread ? t('finding.followUpPlaceholder') : t('finding.askPlaceholder'),
              }),
              askError !== '' ? h('div', { className: 'gcr-error-text', role: 'alert' }, askError) : null,
              h('div', { className: 'gcr-muted' }, thread ? t('finding.followUpHint') : t('finding.sendHint')),
              h(
                'div',
                { className: 'gcr-finding-question-actions' },
                h('button', {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                  disabled: asking || running || draft.trim() === '',
                  onClick: ask,
                }, asking ? t('finding.sending') : thread ? t('finding.followUpSend') : t('finding.send')),
                thread
                  ? null
                  : h('button', {
                    type: 'button',
                    className: 'gcr-btn gcr-btn--small',
                    disabled: asking,
                    onClick: () => {
                      setOpen(false)
                      setAskError('')
                    },
                  }, t('finding.cancel')),
              ),
            )
            : null,
        ),
        finding.withdrawn === 'failed'
          ? h('div', { className: 'gcr-finding-status', 'data-tone': 'warn' }, t('finding.withdrawFailed', { id: finding.noteId ?? '—' }))
          : finding.withdrawn === 'deleted'
            ? h('div', { className: 'gcr-finding-status', 'data-tone': 'ok' }, t('finding.withdrawn'))
            : null,
        published && typeof finding.publishedBody === 'string' && finding.publishedBody !== ''
          ? h(
            'details',
            { className: 'gcr-details' },
            h('summary', null, t('finding.publishedBody')),
            h('p', { className: 'gcr-finding-text' }, finding.publishedBody),
          )
          : null,
      )
    }

    const PANE_DEFAULTS = Object.freeze({ list: 320, findings: 280 })
    const PANE_MIN = Object.freeze({ list: 220, findings: 220, detail: 280 })
    const PANE_SPLITTER = 12
    const PANE_STACKED_WIDTH = 780

    function readPaneWidths() {
      const fallback = { list: PANE_DEFAULTS.list, findings: PANE_DEFAULTS.findings }
      try {
        const saved = JSON.parse(localStorage.getItem('gcr.paneWidths') || 'null')
        const list = Math.round(Number(saved?.list))
        const findings = Math.round(Number(saved?.findings))
        return {
          list: Number.isFinite(list) && list >= PANE_MIN.list ? list : fallback.list,
          findings: Number.isFinite(findings) && findings >= PANE_MIN.findings ? findings : fallback.findings,
        }
      } catch {
        return fallback
      }
    }

    /**
     * The drag handle between two panes. Dragging writes the width straight to
     * the layout's CSS variable, so the page does not re-render on every move,
     * and commits it on release. The keyboard moves it in steps; a double click
     * restores the default.
     */
    function Splitter({ t, which, label, width, widths, hasReview, layoutRef, onResize, onCommit }) {
      const [dragging, setDragging] = useState(false)
      const handleRef = useRef(null)
      const dragRef = useRef(null)

      const limits = () => {
        const total = layoutRef.current === null ? 0 : layoutRef.current.getBoundingClientRect().width
        const max = which === 'list'
          ? total - (hasReview ? widths.findings + PANE_SPLITTER * 2 : PANE_SPLITTER) - PANE_MIN.detail
          : total - widths.list - PANE_SPLITTER * 2 - PANE_MIN.detail
        return {
          min: PANE_MIN[which],
          max: Number.isFinite(max) && max > PANE_MIN[which] ? Math.floor(max) : PANE_MIN[which],
        }
      }

      const restoreBody = (drag) => {
        document.body.style.cursor = drag.cursor
        document.body.style.userSelect = drag.userSelect
      }

      const release = (event) => {
        const drag = dragRef.current
        if (drag === null) return
        dragRef.current = null
        setDragging(false)
        restoreBody(drag)
        const handle = handleRef.current
        if (handle !== null && event !== undefined && typeof handle.releasePointerCapture === 'function') {
          try {
            handle.releasePointerCapture(event.pointerId)
          } catch {
            // The capture may already be gone.
          }
        }
        onCommit()
      }

      useEffect(() => () => {
        const drag = dragRef.current
        if (drag === null) return
        dragRef.current = null
        restoreBody(drag)
      }, [])

      const onPointerDown = (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return
        event.preventDefault()
        const handle = handleRef.current
        if (handle !== null && typeof handle.setPointerCapture === 'function') {
          try {
            handle.setPointerCapture(event.pointerId)
          } catch {
            // Without capture the drag still works while the pointer is over the handle.
          }
        }
        dragRef.current = {
          x: event.clientX,
          width,
          cursor: document.body.style.cursor,
          userSelect: document.body.style.userSelect,
        }
        setDragging(true)
        document.body.style.cursor = 'col-resize'
        document.body.style.userSelect = 'none'
        if (handle !== null && typeof handle.focus === 'function') handle.focus()
      }

      const onPointerMove = (event) => {
        const drag = dragRef.current
        if (drag === null) return
        const { min, max } = limits()
        onResize(which, Math.min(max, Math.max(min, Math.round(drag.width + event.clientX - drag.x))))
      }

      const onKeyDown = (event) => {
        const step = event.shiftKey ? 64 : 16
        const { min, max } = limits()
        let next = null
        if (event.key === 'ArrowLeft') next = width - step
        else if (event.key === 'ArrowRight') next = width + step
        else if (event.key === 'Home') next = min
        else if (event.key === 'End') next = max
        else if (event.key === 'Enter' || event.key === 'Escape') next = PANE_DEFAULTS[which]
        else return
        event.preventDefault()
        onResize(which, Math.min(max, Math.max(min, next)))
        onCommit()
      }

      const reset = () => {
        onResize(which, PANE_DEFAULTS[which])
        onCommit()
      }

      return h('div', {
        className: `gcr-splitter gcr-splitter--${which}`,
        role: 'separator',
        'aria-orientation': 'vertical',
        'aria-label': label,
        'aria-valuenow': width,
        'aria-valuemin': PANE_MIN[which],
        title: t('splitter.hint'),
        tabIndex: 0,
        'data-dragging': dragging ? 'true' : 'false',
        ref: handleRef,
        onPointerDown,
        onPointerMove,
        onPointerUp: release,
        onPointerCancel: release,
        onKeyDown,
        onDoubleClick: reset,
      })
    }

    function SelectAllBox({ t, checked, indeterminate, onChange }) {
      const ref = useRef(null)
      useEffect(() => {
        if (ref.current !== null) ref.current.indeterminate = indeterminate
      }, [indeterminate])
      return h(
        'label',
        { className: 'gcr-select-all' },
        h('input', {
          type: 'checkbox',
          ref,
          checked,
          onChange: (event) => onChange(event.target.checked),
          'aria-label': t('prs.selectAll'),
        }),
        h('span', null, t('prs.selectAll')),
      )
    }

    function Page(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const [config, setConfig] = useState(null)
      const [configError, setConfigError] = useState('')
      const [repo, setRepo] = useState('')
      const [prData, setPrData] = useState({ prs: [], jobs: [], total: 0 })
      const [prsError, setPrsError] = useState('')
      const [loadingPrs, setLoadingPrs] = useState(false)
      const [checked, setChecked] = useState(() => new Set())
      const [active, setActive] = useState(null)
      const [review, setReview] = useState(null)
      const [reviewError, setReviewError] = useState('')
      const [reviewLoading, setReviewLoading] = useState(false)
      const [notice, setNotice] = useState('')
      const [starting, setStarting] = useState(false)
      const [reading, setReading] = useState(false)
      const [modalFinding, setModalFinding] = useState(null)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [skillSaving, setSkillSaving] = useState(false)
      const [commandDraft, setCommandDraft] = useState('')
      const [commandBusy, setCommandBusy] = useState(false)
      const [lgtmTarget, setLgtmTarget] = useState(null)
      const [widths, setWidths] = useState(readPaneWidths)
      const liveWidthsRef = useRef(widths)
      const layoutRef = useRef(null)
      const [reReviewConfirm, setReReviewConfirm] = useState(false)
      const [query, setQuery] = useState(defaultPrQuery)
      const [searchDraft, setSearchDraft] = useState('')
      const pendingOpenRef = useRef(null)
      const pendingNoticeRef = useRef(null)
      const [stats, setStats] = useState(null)
      const [activity, setActivity] = useState([])
      const [overviewOpen, setOverviewOpen] = useState(() => {
        try {
          return typeof localStorage === 'undefined' ? true : localStorage.getItem('gcr.overview') !== '0'
        } catch {
          return true
        }
      })
      const [activeFindingId, setActiveFindingId] = useState(null)
      const [findingFilter, setFindingFilter] = useState('all')
      const [prTags, setPrTags] = useState(() => new Set())
      const repoRef = useRef('')
      const activeRef = useRef(null)
      const queryRef = useRef(query)
      const prCacheRef = useRef(new Map())

      const loadConfig = useCallback(async (force) => {
        try {
          const data = await api(`${API_PREFIX}/config${force ? '?refresh=1' : ''}`)
          setConfig(data)
          setConfigError('')
          if (repoRef.current === '' || !data.repos.includes(repoRef.current)) {
            const saved = typeof localStorage === 'undefined' ? null : localStorage.getItem('gcr.repo')
            const next = saved !== null && data.repos.includes(saved) ? saved : (data.repos[0] || '')
            repoRef.current = next
            setRepo(next)
            if (next !== '' && data.token?.present !== false) setLoadingPrs(true)
            else setLoadingPrs(false)
          }
          return data
        } catch (error) {
          setConfigError(error.message)
          return null
        }
      }, [])

      const loadPrs = useCallback(async (targetRepo, silent, force) => {
        if (!targetRepo) return
        setPrsError('')
        const current = queryRef.current
        const cacheKey = prCacheKey(targetRepo, current)
        // A repository already seen under this query shows its last list at
        // once while the fresh response is on the way; no blank wait.
        const cached = force === true ? undefined : prCacheRef.current.get(cacheKey)
        if (cached !== undefined) setPrData(cached)
        if (!silent) setLoadingPrs(cached === undefined)
        const params = new URLSearchParams({ repo: targetRepo })
        if (current.q !== '') params.set('q', current.q)
        if (current.sort !== 'number-desc') params.set('sort', current.sort)
        if (current.field !== 'created') params.set('field', current.field)
        if (current.from !== '') params.set('from', current.from)
        if (current.to !== '') params.set('to', current.to)
        if (force === true) params.set('refresh', '1')
        try {
          const data = await api(`${API_PREFIX}/prs?${params.toString()}`)
          if (repoRef.current !== targetRepo) return
          const next = {
            prs: Array.isArray(data.prs) ? data.prs : [],
            jobs: Array.isArray(data.jobs) ? data.jobs : [],
            total: Number(data.total) || 0,
          }
          prCacheRef.current.set(cacheKey, next)
          setPrData(next)
          return true
        } catch (error) {
          if (repoRef.current === targetRepo) setPrsError(error.message)
          return false
        } finally {
          if (!silent && repoRef.current === targetRepo) setLoadingPrs(false)
        }
      }, [])

      const loadStats = useCallback(async () => {
        try {
          const data = await api(`${API_PREFIX}/stats`)
          setStats(data.stats || null)
          setActivity(Array.isArray(data.activity) ? data.activity : [])
        } catch {
          // Statistics are supplementary; a failure must not block the page.
        }
      }, [])

      const loadReview = useCallback(async (targetRepo, number) => {
        if (!targetRepo || !Number.isInteger(number)) return
        setReviewLoading(true)
        setReviewError('')
        try {
          const data = await api(`${API_PREFIX}/review?repo=${encodeURIComponent(targetRepo)}&number=${number}`)
          if (repoRef.current === targetRepo && activeRef.current === number) {
            setReview(data.record)
          }
        } catch (error) {
          if (repoRef.current === targetRepo && activeRef.current === number) {
            if (error.status === 404) {
              setReview(null)
            } else {
              setReviewError(error.message)
            }
          }
        } finally {
          if (repoRef.current === targetRepo && activeRef.current === number) setReviewLoading(false)
        }
      }, [])

      useEffect(() => {
        loadConfig(false)
      }, [loadConfig])

      useEffect(() => {
        const timer = window.setTimeout(() => {
          const next = searchDraft.trim()
          setQuery((previous) => (previous.q === next ? previous : { ...previous, q: next }))
        }, 300)
        return () => window.clearTimeout(timer)
      }, [searchDraft])

      useEffect(() => {
        repoRef.current = repo
        setChecked(new Set())
        // A review opened from the overview must survive the repository switch.
        const pending = pendingOpenRef.current
        pendingOpenRef.current = null
        const keep = pending !== null && pending.repo === repo ? pending.number : null
        setActive(keep)
        activeRef.current = keep
        setReview(null)
        setReviewError('')
        setModalFinding(null)
        setReReviewConfirm(false)
        setPrData({ prs: [], jobs: [], total: 0 })
        setPrsError('')
        const pendingNotice = pendingNoticeRef.current
        pendingNoticeRef.current = null
        setNotice(pendingNotice !== null && pendingNotice.repo === repo ? pendingNotice.text : '')
        if (repo !== '') {
          try {
            localStorage.setItem('gcr.repo', repo)
          } catch {
            // localStorage may be unavailable in a restricted webview.
          }
          if (config === null || config.token?.present === false) setLoadingPrs(false)
        }
      }, [repo, config?.token?.present])

      useEffect(() => {
        queryRef.current = query
        if (repoRef.current === '' || config === null || config.token?.present === false) return
        loadPrs(repoRef.current, false)
      }, [repo, query, config?.token?.present, loadPrs])

      const hasActiveJob = useMemo(
        () => (Array.isArray(prData.jobs) ? prData.jobs : []).some((job) => job.status === 'queued' || job.status === 'running'),
        [prData.jobs],
      )

      useEffect(() => {
        if (!repo || !hasActiveJob) return undefined
        let cancelled = false
        let timer = null
        let delay = 1500
        const tick = async () => {
          let ok = false
          try {
            ok = await loadPrs(repo, true)
          } finally {
            delay = ok ? 1500 : Math.min(delay * 2, 15_000)
            if (!cancelled) timer = window.setTimeout(tick, delay)
          }
        }
        timer = window.setTimeout(tick, 1500)
        return () => {
          cancelled = true
          if (timer !== null) window.clearTimeout(timer)
        }
      }, [repo, hasActiveJob, loadPrs])


      useEffect(() => {
        if (!hasActiveJob) loadStats()
      }, [hasActiveJob, loadStats])

      const jobsByNumber = useMemo(() => {
        const map = new Map()
        for (const job of Array.isArray(prData.jobs) ? prData.jobs : []) {
          const previous = map.get(job.number)
          if (previous === undefined || (job.queuedAt || 0) > (previous.queuedAt || 0)) map.set(job.number, job)
        }
        return map
      }, [prData.jobs])

      const activeJob = active === null ? null : (jobsByNumber.get(active) || null)

      useEffect(() => {
        if (active === null || activeJob === null) return
        if (activeJob.status === 'done' || activeJob.status === 'error' || activeJob.status === 'skipped') {
          loadReview(repoRef.current, active)
        }
      }, [active, activeJob?.status, activeJob?.finishedAt, loadReview])

      const selectPr = useCallback((number) => {
        activeRef.current = number
        setActive(number)
        setReview(null)
        setReviewError('')
        setReReviewConfirm(false)
        setActiveFindingId(null)
        loadReview(repoRef.current, number)
      }, [loadReview, prData.prs])

      const openReview = useCallback((targetRepo, number) => {
        if (targetRepo !== repoRef.current) {
          // The repository effect reads this and keeps the PR open after the switch.
          pendingOpenRef.current = { repo: targetRepo, number }
          setRepo(targetRepo)
          return
        }
        activeRef.current = number
        setActive(number)
        setReview(null)
        setReviewError('')
        setReReviewConfirm(false)
        setActiveFindingId(null)
        loadReview(targetRepo, number)
      }, [loadReview])

      // Pane widths: the drag writes the CSS variable, the commit stores it.
      const handleResize = useCallback((which, value) => {
        liveWidthsRef.current = { ...liveWidthsRef.current, [which]: value }
        const layout = layoutRef.current
        if (layout !== null) layout.style.setProperty(which === 'list' ? '--gcr-w1' : '--gcr-w2', `${value}px`)
      }, [])

      const commitWidths = useCallback((persist) => {
        const next = { ...liveWidthsRef.current }
        setWidths(next)
        if (persist !== true) return
        try {
          localStorage.setItem('gcr.paneWidths', JSON.stringify(next))
        } catch {
          // localStorage may be unavailable in a restricted webview.
        }
      }, [])

      const handleCommit = useCallback(() => commitWidths(true), [commitWidths])

      // When the workspace gets narrower, shrink the panes so the detail pane
      // keeps its minimum width. Only the side-by-side layout is affected.
      useEffect(() => {
        const fit = () => {
          const layout = layoutRef.current
          if (layout === null) return
          const total = layout.getBoundingClientRect().width
          if (total < PANE_STACKED_WIDTH) return
          const live = liveWidthsRef.current
          const room = total - PANE_MIN.detail - PANE_SPLITTER * 2
          const list = Math.max(PANE_MIN.list, Math.min(live.list, room - PANE_MIN.findings))
          const findings = Math.max(PANE_MIN.findings, Math.min(live.findings, room - list))
          if (list === live.list && findings === live.findings) return
          liveWidthsRef.current = { list, findings }
          layout.style.setProperty('--gcr-w1', `${list}px`)
          layout.style.setProperty('--gcr-w2', `${findings}px`)
          commitWidths(false)
        }
        fit()
        window.addEventListener('resize', fit)
        return () => window.removeEventListener('resize', fit)
      }, [commitWidths])

      const togglePrTag = useCallback((tagId) => {
        setPrTags((previous) => {
          const next = new Set(previous)
          if (next.has(tagId)) next.delete(tagId)
          else next.add(tagId)
          return next
        })
      }, [])

      /** Store the read mark on the host, then reflect it in the loaded rows. */
      async function markRead(numbers, read) {
        const targets = Array.isArray(numbers) ? numbers.filter((value) => Number.isInteger(value)) : []
        if (targets.length === 0 || reading) return
        setReading(true)
        setNotice('')
        try {
          const data = await api(`${API_PREFIX}/read`, {
            method: 'POST',
            body: { repo: repoRef.current || repo, numbers: targets, read },
          })
          const readFor = data !== null && typeof data === 'object' && data.readFor !== null && typeof data.readFor === 'object'
            ? data.readFor
            : {}
          const at = typeof data?.at === 'string' ? data.at : new Date().toISOString()
          const applyRead = (item) => {
            if (!Object.prototype.hasOwnProperty.call(readFor, String(item.number))) return item
            const next = readFor[item.number] === true
            return { ...item, read: next, readAt: next ? at : null }
          }
          setPrData((previous) => ({ ...previous, prs: previous.prs.map(applyRead) }))
          const key = prCacheKey(repoRef.current || repo, queryRef.current)
          const cached = prCacheRef.current.get(key)
          if (cached !== undefined) prCacheRef.current.set(key, { ...cached, prs: cached.prs.map(applyRead) })
          setNotice(read
            ? t('prs.markedRead', { count: targets.length })
            : t('prs.markedUnread', { count: targets.length }))
        } catch (error) {
          setNotice(error.message)
        } finally {
          setReading(false)
        }
      }

      const toggleOverview = useCallback(() => {
        setOverviewOpen((value) => {
          const next = !value
          try {
            localStorage.setItem('gcr.overview', next ? '1' : '0')
          } catch {
            // localStorage may be unavailable in a restricted webview.
          }
          return next
        })
      }, [])

      async function chooseSkill(name) {
        if (skillSaving || name === activeSkillName) return
        setSkillSaving(true)
        setNotice('')
        try {
          await api(`${API_PREFIX}/review-skill`, { method: 'POST', body: { reviewSkill: name } })
          await loadConfig(false)
          setNotice(t('skill.switched', { name }))
        } catch (error) {
          setNotice(t('skill.saveError', { message: error.message }))
        } finally {
          setSkillSaving(false)
        }
      }

      async function refreshAll() {
        setNotice('')
        const data = await loadConfig(true)
        await loadStats()
        if (repoRef.current !== '' && data !== null && data.token?.present !== false) {
          await loadPrs(repoRef.current, false, true)
          if (activeRef.current !== null) await loadReview(repoRef.current, activeRef.current)
        }
      }

      async function startReview(numbers, force, options = {}) {
        if (!Array.isArray(numbers) || numbers.length === 0) {
          setNotice(t('prs.noSelection'))
          return
        }
        if (starting) return
        if (!skillReady) {
          setNotice(t('page.noSkillBody', { reason: config?.capability?.fallbackReason || '' }))
          return
        }
        const targetRepo = typeof options.repo === 'string' && options.repo !== '' ? options.repo : (repoRef.current || repo)
        const fromCommand = options.fromCommand === true
        let candidates = numbers
        if (!fromCommand) {
          const openNumbers = new Set((Array.isArray(prData.prs) ? prData.prs : []).filter((item) => item.state === 'open' || item.state === '' || item.state === undefined).map((item) => item.number))
          candidates = numbers.filter((number) => openNumbers.has(number))
          if (candidates.length === 0) {
            setNotice(t('prs.noOpenSelection'))
            return
          }
        }
        // The host accepts 100 per request. Selecting more is allowed, but one
        // click sends the first 100; the rest stay selected for the next batch.
        const capped = candidates.length > MAX_BATCH
        const targets = capped ? candidates.slice(0, MAX_BATCH) : candidates
        setStarting(true)
        setNotice('')
        setReReviewConfirm(false)
        try {
          const data = await api(`${API_PREFIX}/review`, {
            method: 'POST',
            body: { repo: targetRepo, numbers: targets, force: force === true },
          })
          const started = Array.isArray(data.started) ? data.started.length : 0
          const skipped = Array.isArray(data.skipped) ? data.skipped.length : 0
          const base = skipped > 0
            ? t('prs.startedSkipped', { started, skipped })
            : t('prs.started', { count: started })
          const noticeText = capped
            ? `${base} ${t('prs.batchCapped', { max: MAX_BATCH, total: candidates.length })}`
            : base
          if (Array.isArray(data.jobs)) {
            setPrData((previous) => ({ ...previous, jobs: data.jobs }))
          }
          if (!fromCommand && capped) {
            // The submitted batch leaves the selection, so a second click
            // continues with the pull requests that are still waiting.
            setChecked((previous) => {
              const next = new Set(previous)
              for (const number of targets) next.delete(number)
              return next
            })
          }
          if (targetRepo !== repoRef.current) {
            // A command may target another repository: switch there so the
            // jobs and results are visible, keeping the notice across the switch.
            if (targets.length === 1) pendingOpenRef.current = { repo: targetRepo, number: targets[0] }
            pendingNoticeRef.current = { repo: targetRepo, text: noticeText }
            setRepo(targetRepo)
          } else {
            setNotice(noticeText)
            await loadPrs(targetRepo, true)
            if (targets.length === 1) selectPr(targets[0])
          }
        } catch (error) {
          setNotice(error.message)
        } finally {
          setStarting(false)
        }
      }

      async function submitCommand() {
        const text = commandDraft.trim()
        if (text === '') {
          setNotice(t('command.empty'))
          return
        }
        if (commandBusy || starting) return
        setCommandBusy(true)
        setNotice('')
        try {
          const parsed = await api(`${API_PREFIX}/command`, {
            method: 'POST',
            body: { text, repo: repoRef.current || repo },
          })
          setCommandDraft('')
          if (parsed.intent === 'lgtm') {
            setLgtmTarget({ repo: parsed.repo, numbers: parsed.numbers, source: 'command' })
            return
          }
          await startReview(parsed.numbers, false, { repo: parsed.repo, fromCommand: true })
        } catch (error) {
          setNotice(error.message)
        } finally {
          setCommandBusy(false)
        }
      }

      function requestLgtm(targetRepo, numbers) {
        const targets = [...new Set((Array.isArray(numbers) ? numbers : [])
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value > 0))]
        if (targets.length === 0) {
          setNotice(t('lgtm.noOpen'))
          return
        }
        setLgtmTarget({ repo: targetRepo, numbers: targets, source: 'button' })
      }

      function handleLgtmDone(data) {
        const targetRepo = lgtmTarget !== null ? lgtmTarget.repo : (repoRef.current || repo)
        const results = Array.isArray(data?.results) ? data.results : []
        const count = (status) => results.filter((item) => item.status === status).length
        const summary = t('lgtm.summary', { posted: count('posted'), already: count('already'), skipped: count('skipped'), failed: count('error') })
        if (targetRepo !== repoRef.current) {
          pendingNoticeRef.current = { repo: targetRepo, text: summary }
          setRepo(targetRepo)
        } else {
          setNotice(summary)
          loadPrs(repoRef.current, true, true)
        }
        loadStats()
      }

      function handleFindingUpdate(updated) {
        setReview((previous) => {
          if (previous === null) return previous
          return {
            ...previous,
            findings: Array.isArray(previous.findings)
              ? previous.findings.map((item) => (item.id === updated.id ? updated : item))
              : previous.findings,
          }
        })
        setModalFinding((previous) => (previous !== null && previous.id === updated.id ? updated : previous))
      }

      function handleFindingRejected(updated) {
        handleFindingUpdate(updated)
        loadPrs(repoRef.current, true)
        loadStats()
      }

      function handlePublished(updated, data) {
        handleFindingUpdate(updated)
        if (data !== undefined && data !== null && typeof data.prState === 'string') {
          setReview((previous) => (previous === null ? previous : { ...previous, prState: data.prState }))
        }
        setModalFinding(null)
        if (data?.withdrawn === 'deleted') setNotice(t('publish.withdrawnDeleted'))
        else if (data?.withdrawn === 'failed') setNotice(t('publish.withdrawnFailed', { id: data.noteId ?? '—' }))
        else setNotice('')
        loadReview(repoRef.current, active)
        loadPrs(repoRef.current, true, true)
        loadStats()
      }

      const prs = Array.isArray(prData.prs) ? prData.prs : []
      const isOpen = (item) => item.state === 'open' || item.state === '' || item.state === undefined
      const prStateOf = (item) => (item.state === 'merged' ? 'merged' : item.state === 'closed' ? 'closed' : 'open')
      const hasReview = (item) => item.review !== null && item.review !== undefined
      const tagMatches = (tag, item) => {
        if (tag === 'open' || tag === 'merged' || tag === 'closed') return prStateOf(item) === tag
        if (tag === 'reviewed') return hasReview(item)
        if (tag === 'unreviewed') return !hasReview(item)
        if (tag === 'read') return item.read === true
        if (tag === 'unread') return item.read !== true
        if (tag === 'high') return hasReview(item) && item.review.highCount > 0
        if (tag === 'stale') return item.review?.stale === true
        if (tag === 'lgtm') return item.lgtm !== null && item.lgtm !== undefined
        return true
      }
      // Tags in one group match any; groups combine. No tag means no filter.
      const shownPrs = prs.filter((item) => PR_TAG_GROUPS.every((group) => {
        const active = group.tags.filter((tag) => prTags.has(tag))
        return active.length === 0 || active.some((tag) => tagMatches(tag, item))
      }))

      const checkedItems = prs.filter((item) => checked.has(item.number))
      const checkedOpen = checkedItems.filter(isOpen)
      const checkedOpenAllLgtm = checkedOpen.length > 0 && checkedOpen.every((item) => item.lgtm !== null && item.lgtm !== undefined)
      const allCheckedRead = checkedItems.length > 0 && checkedItems.every((item) => item.read === true)
      const visibleChecked = shownPrs.filter((item) => checked.has(item.number)).length
      const allChecked = shownPrs.length > 0 && visibleChecked === shownPrs.length
      const someChecked = visibleChecked > 0 && !allChecked
      const activePr = active === null ? null : (prs.find((item) => item.number === active) || null)
      const totalCount = Number(prData.total) || prs.length
      const hasFilters = query.q !== '' || query.from !== '' || query.to !== ''
      const dateOpen = query.from !== '' || query.to !== '' || query.field !== 'created'
      const initializing = config === null && configError === ''
      const canList = config !== null && config.token?.present !== false
      const skillItems = config !== null && config.skills !== null && typeof config.skills === 'object' && Array.isArray(config.skills.items)
        ? config.skills.items
        : []
      const activeSkillName = config !== null && config.capability?.source === 'skill' && typeof config.capability.name === 'string'
        ? config.capability.name
        : ''
      const skillReady = activeSkillName !== ''
      const findings = review !== null && Array.isArray(review.findings) ? review.findings : []
      const visibleFindings = findings.filter((finding) => {
        if (findingFilter === 'published') return finding.status === 'published'
        if (findingFilter === 'draft') return finding.status !== 'published' && finding.status !== 'rejected'
        if (findingFilter === 'rejected') return finding.status === 'rejected'
        if (findingFilter === 'high') return finding.status !== 'rejected' && (finding.severity === 'P0' || finding.severity === 'P1')
        return true
      })
      // Keep the selected finding valid when the list changes (filter, re-review).
      const activeFinding = visibleFindings.find((item) => item.id === activeFindingId) || visibleFindings[0] || null
      const prMerged = (review !== null && review.prState === 'merged') || activePr?.state === 'merged'
      const staleReview = review !== null && activePr !== null &&
        (review.headSha !== activePr.headSha || activePr.review?.stale === true)
      const activeJobRunning = activeJob !== null && (activeJob.status === 'queued' || activeJob.status === 'running')
      const activeJobError = activeJob !== null && activeJob.status === 'error' ? (activeJob.message || '') : ''
      const activeIsOpen = activePr !== null ? isOpen(activePr) : (review === null || (review.prState !== 'merged' && review.prState !== 'closed'))
      const activeLgtm = activePr !== null && activePr.lgtm !== null && activePr.lgtm !== undefined
      const omitted = review !== null && Array.isArray(review.omitted) ? review.omitted : []
      const batches = review !== null && Array.isArray(review.batches) ? review.batches : []
      const visibleJobs = (Array.isArray(prData.jobs) ? prData.jobs : [])
        .filter((job) => job.status === 'queued' || job.status === 'running' || job.status === 'error' || job.status === 'skipped')
        .slice(-8)
      const modelText = config === null || config.model === null || config.model === undefined
        ? ''
        : t('page.model', {
          model: [
            `${config.model.provider}/${config.model.model}`,
            config.model.source === 'preference'
              ? t('page.modelPreference')
              : config.model.source === 'plugin' ? t('page.modelPlugin') : t('page.modelDefault'),
            Number.isFinite(config.model.contextWindow) && config.model.contextWindow > 0
              ? t('page.contextWindow', { n: formatCount(config.model.contextWindow) })
              : '',
          ].filter(Boolean).join(' · '),
        })
      const tokenSourceText = config !== null && config.token?.present === true && config.token.source
        ? t('page.tokenSource', { source: config.token.source })
        : ''
      const infoText = [modelText, tokenSourceText].filter(Boolean).join(' · ')

      /** Review status of one PR row: a tone and a short label. */
      const statusOf = (item) => {
        const job = jobsByNumber.get(item.number) || null
        if (item.state === 'merged') return { tone: 'merged', label: t('row.merged'), tip: t('row.mergedTip') }
        if (item.state === 'closed') return { tone: 'closed', label: t('row.closed'), tip: t('row.closedTip') }
        if (job && job.status === 'running') return { tone: 'info', label: t('row.running') }
        if (job && job.status === 'queued') return { tone: 'info', label: t('row.queued') }
        if (job && job.status === 'error') return { tone: 'err', label: t('row.error') }
        const record = item.review
        if (record !== null && record !== undefined) {
          if (record.stale) return { tone: 'warn', label: t('row.stale'), tip: t('row.staleTip') }
          if (record.findingsCount === 0) return { tone: 'ok', label: t('row.clean') }
          if (record.publishedCount >= record.findingsCount) return { tone: 'ok', label: t('row.reviewed', { count: record.findingsCount }) }
          return { tone: 'warn', label: t('row.reviewed', { count: record.findingsCount }) }
        }
        return { tone: 'idle', label: job && job.status === 'skipped' ? t('row.skipped') : t('row.notReviewed') }
      }
      const prRow = (item) => {
        const status = statusOf(item)
        const review = item.review
        return h(
          'li',
          {
            key: item.number,
            className: `gcr-pr-row${active === item.number ? ' is-active' : ''}`,
            'data-state': prStateOf(item),
            'data-read': item.read === true ? 'true' : 'false',
            'data-lgtm': item.lgtm !== null && item.lgtm !== undefined ? 'true' : 'false',
          },
          h('input', {
            type: 'checkbox',
            className: 'gcr-pr-check',
            checked: checked.has(item.number),
            title: t('prs.selectTip'),
            onChange: (event) => {
              const value = event.target.checked
              setChecked((previous) => {
                const next = new Set(previous)
                if (value) next.add(item.number)
                else next.delete(item.number)
                return next
              })
            },
            onClick: (event) => event.stopPropagation(),
            'aria-label': `PR #${item.number}`,
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'gcr-pr-main',
              'aria-current': active === item.number ? 'true' : undefined,
              onClick: () => selectPr(item.number),
            },
            h(
              'span',
              { className: 'gcr-pr-title', title: item.title },
              item.read === true ? null : h('span', { className: 'gcr-unread-dot', title: t('prs.unread'), 'aria-label': t('prs.unread') }),
              h('span', { className: 'gcr-pr-number' }, `#${item.number}`),
              h('span', { className: 'gcr-pr-title-text' }, item.title || t('prs.untitled')),
            ),
            h('span', { className: 'gcr-pr-status', 'data-tone': status.tone, title: status.tip }, h('span', { className: 'gcr-dot', 'aria-hidden': 'true' }), status.label),
            h(
              'span',
              { className: 'gcr-pr-meta' },
              item.read === true ? h('span', { className: 'gcr-read-badge' }, `✓ ${t('prs.read')}`) : null,
              item.lgtm !== null && item.lgtm !== undefined ? h('span', { className: 'gcr-lgtm-badge' }, `✓ ${t('row.lgtm')}`) : null,
              item.read === true || (item.lgtm !== null && item.lgtm !== undefined) ? ' · ' : '',
              `${item.author || '—'} · ${t('prs.createdLabel')} ${formatShortTime(item.createdAt)} · +${formatCount(item.additions)} / -${formatCount(item.deletions)}${review && review.publishedCount > 0 ? ` · ${t('row.published', { count: review.publishedCount })}` : ''}${review && review.rejectedCount > 0 ? ` · ${t('row.rejected', { count: review.rejectedCount })}` : ''}`,
            ),
          ),
        )
      }

      const prPane = h(
        'section',
        { className: 'gcr-pane gcr-pane--list', 'aria-label': t('pane.prs') },
        h(
          'div',
          { className: 'gcr-pane-head' },
          h('h2', { className: 'gcr-pane-title' }, t('pane.prs'), h('span', { className: 'gcr-muted' }, initializing || (loadingPrs && prs.length === 0) ? t('page.loading') : t('prs.showing', { shown: shownPrs.length, total: totalCount }))),
          h(
            'div',
            { className: 'gcr-filters', role: 'group', 'aria-label': t('prs.status.title'), title: t('prs.filterHint') },
            h(
              'div',
              { className: 'gcr-seg' },
              h('button', {
                type: 'button',
                'data-active': prTags.size === 0 ? 'true' : 'false',
                'aria-pressed': prTags.size === 0 ? 'true' : 'false',
                onClick: () => setPrTags(new Set()),
              }, t('pane.all')),
            ),
            PR_TAG_GROUPS.map((group) => h(
              'div',
              { key: group.key, className: 'gcr-seg', role: 'group', 'aria-label': t(`prs.group.${group.key}`) },
              group.tags.map((tag) => h(
                'button',
                {
                  key: tag,
                  type: 'button',
                  'data-active': prTags.has(tag) ? 'true' : 'false',
                  'aria-pressed': prTags.has(tag) ? 'true' : 'false',
                  onClick: () => togglePrTag(tag),
                },
                t(`prs.filter.${tag}`),
              )),
            )),
          ),
          canList
            ? h(
              'div',
              { className: 'gcr-toolbar', style: { width: '100%' } },
              h('input', {
                type: 'search',
                value: searchDraft,
                onChange: (event) => setSearchDraft(event.target.value),
                placeholder: t('prs.searchPlaceholder'),
                'aria-label': t('prs.search'),
              }),
              h(
                'select',
                {
                  value: query.sort,
                  onChange: (event) => setQuery((previous) => ({ ...previous, sort: event.target.value })),
                  'aria-label': t('prs.sort'),
                },
                SORT_VALUES.map((value) => h('option', { key: value, value }, t(`prs.sort.${value}`))),
              ),
              dateOpen
                ? h(
                  React.Fragment,
                  null,
                  h(
                    'select',
                    {
                      value: query.field,
                      onChange: (event) => setQuery((previous) => ({ ...previous, field: event.target.value })),
                      'aria-label': t('prs.dateField'),
                    },
                    ['created', 'updated'].map((value) => h('option', { key: value, value }, t(`prs.field.${value}`))),
                  ),
                  h('input', {
                    type: 'date',
                    value: query.from,
                    onChange: (event) => setQuery((previous) => ({ ...previous, from: event.target.value })),
                    'aria-label': t('prs.from'),
                  }),
                  h('input', {
                    type: 'date',
                    value: query.to,
                    onChange: (event) => setQuery((previous) => ({ ...previous, to: event.target.value })),
                    'aria-label': t('prs.to'),
                  }),
                )
                : null,
              [['prs.preset2', 2], ['prs.presetToday', 1], ['prs.preset7', 7], ['prs.preset30', 30]].map(([key, days]) => h(
                'button',
                {
                  type: 'button',
                  key,
                  className: 'gcr-btn gcr-btn--small',
                  onClick: () => setQuery((previous) => ({ ...previous, ...presetRange(days) })),
                },
                t(key),
              )),
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--small',
                'aria-expanded': dateOpen ? 'true' : 'false',
                onClick: () => {
                  const range = presetRange(30)
                  setQuery((previous) => (previous.from !== '' || previous.to !== '' || previous.field !== 'created'
                    ? { ...previous, field: 'created', from: '', to: '' }
                    : { ...previous, from: range.from, to: range.to }))
                },
              }, t('prs.dateFilter')),
              hasFilters
                ? h('button', {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--link gcr-btn--small',
                  onClick: () => {
                    setSearchDraft('')
                    setQuery({ ...defaultPrQuery(), from: '', to: '' })
                  },
                }, t('prs.clearFilters'))
                : null,
            )
            : null,
        ),
        canList
          ? h(
            'div',
            { className: 'gcr-list-actions' },
            h(SelectAllBox, {
              t,
              checked: allChecked,
              indeterminate: someChecked,
              onChange: (value) => {
                if (value) setChecked(new Set(shownPrs.map((item) => item.number)))
                else setChecked(new Set())
              },
            }),
            h('span', { className: 'gcr-muted' }, t('prs.selected', { count: checkedItems.length })),
            checkedItems.length > 0
              ? h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--link gcr-btn--small',
                disabled: starting || reading,
                onClick: () => setChecked(new Set()),
              }, t('prs.clearSelection'))
              : null,
            h(
              'div',
              { className: 'gcr-action-group' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--small',
                  disabled: reading || checkedItems.length === 0,
                  title: checkedItems.length === 0 ? t('prs.selectTip') : undefined,
                  onClick: () => markRead(checkedItems.map((item) => item.number), !allCheckedRead),
                },
                reading
                  ? t('prs.savingRead')
                  : allCheckedRead
                    ? t('prs.markUnread')
                    : t('prs.markRead'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--small',
                  disabled: starting || checkedOpen.length === 0 || checkedOpenAllLgtm,
                  title: checkedOpenAllLgtm ? t('prs.lgtmDoneTip') : checkedOpen.length === 0 ? t('lgtm.noOpen') : t('prs.lgtmTip'),
                  onClick: () => requestLgtm(repoRef.current || repo, checkedOpen.map((item) => item.number)),
                },
                checkedOpenAllLgtm ? t('prs.lgtmDone', { count: checkedOpen.length }) : t('prs.lgtm', { count: checkedOpen.length }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                  disabled: starting || checkedOpen.length === 0 || !skillReady,
                  title: !skillReady ? t('skill.noneHint') : checkedOpen.length < checkedItems.length ? t('prs.nonOpenExcluded') : undefined,
                  onClick: () => startReview(checkedOpen.map((item) => item.number), false),
                },
                starting ? t('prs.reviewing') : t('prs.reviewSelected', { count: checkedOpen.length }),
              ),
            ),
          )
          : null,
        canList
          ? h(
            'div',
            { className: 'gcr-command' },
            h('input', {
              type: 'text',
              value: commandDraft,
              onChange: (event) => setCommandDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key !== 'Enter' || event.shiftKey) return
                if (event.nativeEvent && event.nativeEvent.isComposing) return
                event.preventDefault()
                submitCommand()
              },
              placeholder: t('command.placeholder'),
              'aria-label': t('command.label'),
              disabled: commandBusy || starting,
            }),
            h('button', {
              type: 'button',
              className: 'gcr-btn gcr-btn--small',
              disabled: commandBusy || starting || commandDraft.trim() === '',
              onClick: submitCommand,
            }, commandBusy ? t('command.running') : t('command.run')),
          )
          : null,
        shownPrs.some((item) => !isOpen(item))
          ? h('div', { className: 'gcr-list-note' }, t('prs.mergedNote'))
          : null,
        visibleJobs.length > 0
          ? h(
            'div',
            { className: 'gcr-jobs', role: 'status' },
            h('div', { className: 'gcr-jobs-title' }, t('prs.jobsTitle')),
            visibleJobs.map((job) => h(
              'div',
              { className: 'gcr-job-row', key: `${job.key}:${job.queuedAt}`, 'data-status': job.status },
              h(
                'button',
                {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--link gcr-btn--small',
                  onClick: () => selectPr(job.number),
                },
                t('prs.jobRow', { number: job.number, stage: job.stage || job.status }),
              ),
              job.message ? h('span', null, job.message) : null,
            )),
          )
          : null,
        h(
          'div',
          { className: 'gcr-pane-body' },
          prsError !== ''
            ? h(Banner, {
              t,
              tone: 'err',
              title: t('prs.errorTitle'),
              text: prsError,
              action: h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: () => loadPrs(repo, false, true) }, t('page.retry')),
            })
            : null,
          initializing || (loadingPrs && prs.length === 0 && prsError === '')
            ? h('div', { className: 'gcr-empty' }, h(Loader, { t }))
            : !canList
              ? null
              : prs.length === 0
                ? (prsError === '' ? h('div', { className: 'gcr-empty' }, h('p', null, hasFilters ? t('prs.noMatch') : t('prs.empty'))) : null)
                : shownPrs.length === 0
                  ? h('div', { className: 'gcr-empty' }, h('p', null, t('prs.noMatchStatus')))
                  : h('ul', { className: 'gcr-pr-list' }, shownPrs.map(prRow)),
        ),
      )

      const findingRow = (finding, index) => h(
        'button',
        {
          key: finding.id,
          type: 'button',
          className: `gcr-finding-row${activeFinding !== null && activeFinding.id === finding.id ? ' is-active' : ''}`,
          'aria-current': activeFinding !== null && activeFinding.id === finding.id ? 'true' : undefined,
          'data-rejected': finding.status === 'rejected' ? 'true' : 'false',
          onClick: () => setActiveFindingId(finding.id),
        },
        h('span', { className: `gcr-sev gcr-sev--${String(finding.severity || 'P2').toLowerCase()} gcr-finding-row-sev` }, finding.severity || 'P2'),
        h(
          'span',
          { className: 'gcr-finding-row-top' },
          h('span', { className: 'gcr-chip' }, finding.category),
          finding.questions && finding.questions.length > 0
            ? h('span', { className: 'gcr-flag', 'data-tone': 'brand' }, `💬 ${finding.questions.length}`)
            : null,
        ),
        h('span', { className: 'gcr-finding-row-title', title: finding.title }, finding.title),
        h('span', { className: 'gcr-finding-row-meta' }, `${finding.path.split('/').pop()}:${finding.line}`),
        h(
          'span',
          { className: 'gcr-finding-row-flags' },
          finding.status === 'rejected'
            ? h('span', { className: 'gcr-flag', 'data-tone': 'warn' }, t('finding.flag.rejected'))
            : finding.status === 'published'
              ? h('span', { className: 'gcr-flag', 'data-tone': 'ok' }, '✓ ', t('finding.flag.published'))
              : finding.status === 'unknown' || finding.status === 'posting'
                ? h('span', { className: 'gcr-flag', 'data-tone': 'warn' }, t('finding.flag.unknown'))
                : h('span', { className: 'gcr-flag' }, t('finding.flag.draft')),
          staleReview ? h('span', { className: 'gcr-flag', 'data-tone': 'warn' }, t('finding.flag.stale')) : null,
        ),
      )

      const findingsPane = h(
          'section',
          { className: 'gcr-pane gcr-pane--findings', 'aria-label': t('pane.findings') },
          h(
            'div',
            { className: 'gcr-pane-head' },
            h('h2', { className: 'gcr-pane-title' }, t('pane.findings'), h('span', { className: 'gcr-muted' }, t('pane.findings.sub', { count: visibleFindings.length, total: findings.length }))),
            h(
              'div',
              { className: 'gcr-seg', role: 'group', 'aria-label': t('pane.findings') },
              [['all', t('pane.all')], ['high', t('pane.filter.high')], ['draft', t('pane.filter.draft')], ['published', t('pane.filter.published')], ['rejected', t('pane.filter.rejected')]].map(([value, label]) => h(
                'button',
                {
                  key: value,
                  type: 'button',
                  'data-active': findingFilter === value ? 'true' : 'false',
                  'aria-pressed': findingFilter === value ? 'true' : 'false',
                  onClick: () => setFindingFilter(value),
                },
                label,
              )),
            ),
            h(
              'div',
              { className: 'gcr-detail-head', style: { width: '100%', marginTop: 4 } },
              h('h3', { className: 'gcr-detail-title' }, `#${active} ${activePr?.title || review?.title || ''}`),
              h(
                'div',
                { className: 'gcr-detail-meta' },
                h(
                  'a',
                  {
                    className: 'gcr-open-link',
                    href: activePr?.webUrl || review?.webUrl || `https://gitcode.com/${repo}/pull/${active}`,
                    target: '_blank',
                    rel: 'noreferrer',
                  },
                  t('detail.open'),
                  h('span', { 'aria-hidden': 'true' }, '↗'),
                ),
                h('span', null, t('detail.head', { sha: shortSha(activePr?.headSha || review?.headSha) })),
                review !== null && activePr !== null && review.headSha !== activePr.headSha
                  ? h('span', { className: 'gcr-flag', 'data-tone': 'warn' }, t('detail.staleShort', { sha: shortSha(review.headSha) }))
                  : null,
                review?.reviewedAt ? h('span', null, t('detail.reviewedAt', { time: formatTime(review.reviewedAt) })) : null,
                review?.model ? h('span', null, t('detail.model', { model: review.model })) : null,
                review?.capability ? h('span', null, t('detail.capability', {
                  name: review.capability.source === 'skill'
                    ? (review.capability.name || review.capability.requested || 'skill')
                    : t('settings.capabilityBuiltin'),
                })) : null,
                batches.length > 1 ? h('span', null, t('detail.batches', { count: batches.length })) : null,
                activePr?.lgtm !== null && activePr?.lgtm !== undefined
                  ? h('span', { className: 'gcr-lgtm-badge' }, `✓ ${t('row.lgtm')}`)
                  : null,
              ),
            ),
            h(
              'div',
              { className: 'gcr-detail-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--small',
                  disabled: starting || activeJobRunning || !activeIsOpen || activeLgtm,
                  title: activeLgtm ? t('detail.lgtmDoneTip') : !activeIsOpen ? t('lgtm.mergedTip') : t('detail.lgtm'),
                  onClick: () => requestLgtm(repoRef.current || repo, [active]),
                },
                activeLgtm ? t('detail.lgtmDone') : t('detail.lgtm'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--small',
                  disabled: starting || activeJobRunning || !skillReady,
                  title: !skillReady ? t('skill.noneHint') : undefined,
                  onClick: () => {
                    if (review === null) startReview([active], true)
                    else setReReviewConfirm(true)
                  },
                },
                review === null ? t('detail.reviewThis') : t('detail.reReview'),
              ),
            ),
            activeJobRunning
              ? h('div', { className: 'gcr-warning', role: 'status', style: { width: '100%', marginTop: 2 } }, h(Loader, { t, label: t('detail.runningStage', { stage: activeJob.stage || activeJob.status }) }))
              : null,
            review !== null && reReviewConfirm
              ? h(
                'div',
                { className: 'gcr-warning', role: 'status', style: { width: '100%', marginTop: 2 } },
                h('div', null, t('detail.reReviewConfirm')),
                h(
                  'div',
                  { className: 'gcr-finding-question-actions' },
                  h('button', {
                    type: 'button',
                    className: 'gcr-btn gcr-btn--primary gcr-btn--small',
                    disabled: starting || !skillReady,
                    onClick: () => {
                      setReReviewConfirm(false)
                      startReview([active], true)
                    },
                  }, t('detail.reReviewConfirmAction')),
                  h('button', {
                    type: 'button',
                    className: 'gcr-btn gcr-btn--small',
                    onClick: () => setReReviewConfirm(false),
                  }, t('detail.cancel')),
                ),
              )
              : null,
            activeJobError !== '' ? h(Banner, { t, tone: 'err', title: t('detail.reviewFailedTitle'), text: activeJobError, style: { width: '100%' } }) : null,
            activeJob !== null && activeJob.status === 'skipped' && review === null
              ? h('div', { className: 'gcr-warning', role: 'status', style: { width: '100%' } }, activeJob.message || t('row.skipped'))
              : null,
          ),
          h(
            'div',
            { className: 'gcr-pane-body' },
            reviewError !== ''
              ? h(Banner, {
                t,
                tone: 'err',
                title: t('detail.errorTitle'),
                text: reviewError,
                action: h('button', {
                  type: 'button',
                  className: 'gcr-btn gcr-btn--small',
                  onClick: () => loadReview(repoRef.current, active),
                }, t('page.retry')),
              })
              : null,
            reviewLoading && review === null
              ? h('div', { className: 'gcr-empty' }, h(Loader, { t, label: t('detail.loading') }))
              : null,
            !reviewLoading && review === null && reviewError === ''
              ? h('div', { className: 'gcr-empty' }, h('p', null, t('detail.noReview')))
              : null,
            prMerged ? h('div', { className: 'gcr-warning', role: 'status' }, t('detail.merged')) : null,
            staleReview ? h('div', { className: 'gcr-warning', role: 'status' }, t('detail.stale')) : null,
            review !== null && Number.isFinite(review.reviewedFiles) && review.reviewedFiles > 0 && review.reviewedFiles < (Number(review.files) || 0)
              ? h('div', { className: 'gcr-warning', role: 'status' }, t('review.coverage', { reviewed: formatCount(review.reviewedFiles), total: formatCount(review.files) }))
              : null,
            omitted.length > 0
              ? h(
                'div',
                { className: 'gcr-warning', role: 'status' },
                h('div', null, t('review.omittedWarning')),
                h('details', { className: 'gcr-details' }, h('summary', null, t('review.omittedTitle', { count: omitted.length })), h('ul', null, omitted.map((item, index) => h('li', { key: index }, item)))),
              )
              : null,
            batches.length > 1
              ? h(
                'details',
                { className: 'gcr-details' },
                h('summary', null, t('review.batchTitle', { count: batches.length })),
                h('ul', null, batches.map((batch, index) => h(
                  'li',
                  { key: batch.index ?? index },
                  batch.failed
                    ? t('review.batchFailed', { index: (batch.index ?? index) + 1, message: batch.error || '' })
                    : t('review.batchLine', {
                      index: (batch.index ?? index) + 1,
                      files: Array.isArray(batch.files) ? batch.files.length : 0,
                      reviewed: batch.reviewedFiles ?? 0,
                      scale: batch.scale && batch.scale < 1 ? t('review.batchScale', { percent: Math.round(batch.scale * 100) }) : '',
                    }),
                ))),
              )
              : null,
            review !== null
              ? h(
                'details',
                { className: 'gcr-details', open: findings.length === 0 },
                h('summary', null, `${t('pane.summary')} · ${t('detail.model', { model: review.model || '' })}`),
                h('p', { className: 'gcr-finding-text' }, review.summary || ''),
                Array.isArray(review.verified) && review.verified.length > 0
                  ? h('details', { className: 'gcr-details' }, h('summary', null, `${t('verified.title')} (${review.verified.length})`), h('ul', null, review.verified.map((item, index) => h('li', { key: index }, item))))
                  : null,
                Array.isArray(review.warnings) && review.warnings.length > 0
                  ? h('details', { className: 'gcr-details' }, h('summary', null, `${t('warnings.title')} (${review.warnings.length})`), h('ul', null, review.warnings.map((item, index) => h('li', { key: index }, item))))
                  : null,
              )
              : null,
            review !== null && findings.length === 0
              ? h('div', { className: 'gcr-card' }, h('p', { className: 'gcr-finding-text' }, t('findings.empty')))
              : null,
            review !== null && findings.length > 0 && visibleFindings.length === 0
              ? h('div', { className: 'gcr-empty' }, h('p', null, t('findings.noMatch')))
              : null,
            review !== null
              ? h('div', { className: 'gcr-finding-list' }, visibleFindings.map((finding) => findingRow(finding)))
              : null,
          ),
        )

      const detailPane = h(
        'section',
        { className: 'gcr-pane gcr-pane--detail', 'aria-label': t('pane.detail') },
        h('div', { className: 'gcr-pane-head' }, h('h2', { className: 'gcr-pane-title' }, t('pane.detail'))),
        h(
          'div',
          { className: 'gcr-pane-body gcr-detail-pane-body' },
          activeFinding === null
            ? h('div', { className: 'gcr-empty' }, h('p', null, active === null ? t('pane.detail.placeholderBody') : t('pane.detail.placeholder')))
            : h(FindingCard, {
              key: activeFinding.id,
              t,
              repo,
              number: active,
              index: findings.indexOf(activeFinding),
              finding: activeFinding,
              stale: staleReview,
              running: activeJobRunning,
              merged: prMerged,
              onUpdate: handleFindingUpdate,
              onRejected: handleFindingRejected,
              onPublish: (item) => setModalFinding(item),
            }),
        ),
      )

      return h(
        'div',
        { className: 'gcr-root' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'gcr-top' },
          h(
            'div',
            { className: 'gcr-head' },
            h(
              'div',
              { className: 'gcr-heading' },
              h('h1', null, t('page.title')),
              h(RepoPicker, {
                t,
                repos: config !== null && Array.isArray(config.repos) ? config.repos : [],
                value: repo,
                onChange: (next) => setRepo(next),
              }),
              infoText !== '' ? h('span', { className: 'gcr-model-line' }, infoText) : null,
            ),
            h(
              'div',
              { className: 'gcr-head-actions' },
              h(SkillPicker, {
                t,
                items: skillItems,
                value: activeSkillName,
                disabled: skillSaving,
                saving: skillSaving,
                onSelect: (name) => { chooseSkill(name) },
              }),
              h(ModelPicker, { t, config, onChanged: () => loadConfig(false) }),
              h('button', {
                type: 'button',
                className: 'gcr-btn gcr-btn--small',
                'aria-expanded': overviewOpen ? 'true' : 'false',
                onClick: toggleOverview,
              }, overviewOpen ? t('overview.toggle') : t('overview.toggleShow')),
              h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: refreshAll }, t('page.refresh')),
              h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: () => setSettingsOpen(true) }, t('settings.title')),
            ),
          ),
          configError !== ''
            ? h(Banner, {
              t,
              tone: 'err',
              title: t('page.errorTitle'),
              text: configError,
              action: h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: () => loadConfig(false) }, t('page.retry')),
            })
            : null,
          config !== null && config.token && config.token.present === false
            ? h(Banner, {
              t,
              tone: 'warn',
              title: t('page.tokenMissingTitle'),
              text: t('page.tokenMissingBody'),
              action: h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: () => setSettingsOpen(true) }, t('settings.title')),
            })
            : null,
          config !== null && config.modelError
            ? h(Banner, { t, tone: 'warn', title: t('page.noModelTitle'), text: config.modelError })
            : null,
          config !== null && config.capability && config.capability.source !== 'skill'
            ? h(Banner, {
              t,
              tone: 'warn',
              title: t('page.noSkillTitle'),
              text: t('page.noSkillBody', { reason: config.capability.fallbackReason || '' }),
              action: h('button', { type: 'button', className: 'gcr-btn gcr-btn--small', onClick: () => setSettingsOpen(true) }, t('settings.title')),
            })
            : null,
          notice !== ''
            ? h('div', { className: 'gcr-notice', role: 'status' }, notice)
            : null,
          overviewOpen
            ? h('div', { className: 'gcr-overview-wrap' }, h(Overview, { t, stats, activity, onOpenReview: openReview }))
            : null,
        ),
        h(
          'div',
          { className: 'gcr-body' },
          h(
            'div',
            {
              className: 'gcr-layout',
              ref: layoutRef,
              'data-has-review': active !== null ? 'true' : 'false',
              style: { '--gcr-w1': `${widths.list}px`, '--gcr-w2': `${widths.findings}px` },
            },
            prPane,
            h(Splitter, {
              key: 'splitter-list',
              t,
              which: 'list',
              label: t('splitter.list'),
              width: widths.list,
              widths,
              hasReview: active !== null,
              layoutRef,
              onResize: handleResize,
              onCommit: handleCommit,
            }),
            active === null ? null : findingsPane,
            active === null
              ? null
              : h(Splitter, {
                key: 'splitter-findings',
                t,
                which: 'findings',
                label: t('splitter.findings'),
                width: widths.findings,
                widths,
                hasReview: true,
                layoutRef,
                onResize: handleResize,
                onCommit: handleCommit,
              }),
            detailPane,
          ),
        ),
        settingsOpen
          ? h(SettingsModal, {
            t,
            config,
            onClose: () => setSettingsOpen(false),
            onChanged: () => loadConfig(false),
          })
          : null,
        lgtmTarget !== null
          ? h(LgtmModal, {
            t,
            repo: lgtmTarget.repo,
            numbers: lgtmTarget.numbers,
            onClose: () => setLgtmTarget(null),
            onDone: handleLgtmDone,
          })
          : null,
        modalFinding !== null
          ? h(PublishModal, {
            t,
            repo,
            number: active,
            finding: modalFinding,
            merged: prMerged,
            onClose: () => setModalFinding(null),
            onSuccess: handlePublished,
            onReload: () => {
              loadReview(repoRef.current, active)
              loadPrs(repoRef.current, true, true)
            },
          })
          : null,
      )
    }

    function PanelIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 18
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': 'true' },
        h('path', {
          d: 'M9 4.5h13.5L28 10v19.5a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-23a2 2 0 0 1 2-2Z',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M22.5 4.5V10H28', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round' }),
        h('path', { d: 'M11 13.5h9M11 18h6M11 22.5h4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('circle', { cx: 25.2, cy: 25.2, r: 7.3, fill: 'currentColor' }),
        h('path', {
          d: 'm21.6 25.3 2.4 2.4 4.4-4.8',
          fill: 'none',
          stroke: 'var(--dsw-alias-bg-base)',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => {
        const en = ctx.locale.register(NS, 'en', EN)
        const zh = ctx.locale.register(NS, 'zh', ZH)
        return () => {
          en()
          zh()
        }
      }, 'gitcode-pr-review: dictionaries')
      ctx.slots.inject('main', () => ctx.slots.register(
        { name: 'main', key: PANEL_ID, locale: NS },
        Page,
      ))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          locale: NS,
          label: () => t('panel.label'),
        },
        PanelIcon,
      ))
    }

    return { name: PANEL_ID, inject: ['slots', 'locale'], apply }
  },
})
