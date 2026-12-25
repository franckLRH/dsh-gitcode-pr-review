import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCommand } from '../commands.js'

const repos = ['Ascend/fbgemm-ascend', 'Ascend/ops-rec', 'Ascend/RecSDK', 'Ascend/torchrec-ascend']
const parse = (text, fallbackRepo = 'Ascend/ops-rec') => parseCommand(text, { repos, fallbackRepo })

test('中文句子：仓库 + 检视 + 多个 PR 编号', () => {
  assert.deepEqual(parse('Ascend/RecSDK仓库，检视一下3456，438等PR'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [3456, 438],
  })
  assert.deepEqual(parse('RecSDK仓库，检视一下 12（PR 号）、34 等 pr'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [12, 34],
  })
  assert.deepEqual(parse('ops-rec仓库 检视下 #7 和 #9'), {
    ok: true, intent: 'review', repo: 'Ascend/ops-rec', numbers: [7, 9],
  })
  assert.deepEqual(parse('帮我看看 torchrec-ascend 的 55'), {
    ok: true, intent: 'review', repo: 'Ascend/torchrec-ascend', numbers: [55],
  })
  assert.deepEqual(parse('review RecSDK 123 and 456'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [123, 456],
  })
  assert.deepEqual(parse('RecSDK 123 审核一下'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [123],
  })
})

test('中文句子：仓库 + 多个 PR + 加分', () => {
  assert.deepEqual(parse('RecSDK仓库，3456，438等 pr加一下分'), {
    ok: true, intent: 'lgtm', repo: 'Ascend/RecSDK', numbers: [3456, 438],
  })
  assert.deepEqual(parse('给 RecSDK 的 123、456 加分'), {
    ok: true, intent: 'lgtm', repo: 'Ascend/RecSDK', numbers: [123, 456],
  })
  assert.deepEqual(parse('ops-rec 88 /lgtm'), {
    ok: true, intent: 'lgtm', repo: 'Ascend/ops-rec', numbers: [88],
  })
  assert.deepEqual(parse('Ascend/fbgemm-ascend 的 5 和 6 点个赞'), {
    ok: true, intent: 'lgtm', repo: 'Ascend/fbgemm-ascend', numbers: [5, 6],
  })
})

test('没有写仓库时使用当前页面仓库', () => {
  assert.deepEqual(parse('123 456 检视一下', 'Ascend/fbgemm-ascend'), {
    ok: true, intent: 'review', repo: 'Ascend/fbgemm-ascend', numbers: [123, 456],
  })
  assert.equal(parse('123 检视一下', '').ok, false)
  assert.match(parse('123 检视一下', '').error, /没有识别到仓库/)
})

test('只写仓库所有者且无法唯一确定时报错，不猜测', () => {
  const result = parse('Ascend仓库 123 检视一下')
  assert.equal(result.ok, false)
  assert.match(result.error, /有多个仓库/)
  assert.match(result.error, /fbgemm-ascend/)
})

test('同时出现检视和加分、多个仓库、没有动作、没有 PR 号都会报错', () => {
  const both = parse('RecSDK 123 检视一下然后加分')
  assert.equal(both.ok, false)
  assert.match(both.error, /同时出现了「检视」和「加分」/)
  const multi = parse('RecSDK 和 ops-rec 123 检视')
  assert.equal(multi.ok, false)
  assert.match(multi.error, /多个仓库/)
  const none = parse('RecSDK 123')
  assert.equal(none.ok, false)
  assert.match(none.error, /没有识别到要做什么/)
  const noNumber = parse('RecSDK仓库，检视一下等PR')
  assert.equal(noNumber.ok, false)
  assert.match(noNumber.error, /没有识别到 PR 编号/)
  assert.equal(parse('   ').ok, false)
  assert.equal(parseCommand('RecSDK 1 检视', { repos: [] }).ok, false)
})

test('写了一个不在配置里的仓库时不会悄悄用当前仓库代替', () => {
  const explicit = parse('Ascend/NewRepo 123 检视', 'Ascend/ops-rec')
  assert.equal(explicit.ok, false)
  assert.match(explicit.error, /仓库「Ascend\/NewRepo」不在插件配置里/)
  const named = parse('NewRepo仓库 123 检视', 'Ascend/ops-rec')
  assert.equal(named.ok, false)
  assert.match(named.error, /仓库「NewRepo」不在插件配置里/)
  // Repo names are matched case-insensitively.
  assert.deepEqual(parse('recsdk仓库 5 检视', ''), { ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [5] })
})

test('数量和版本号不会被误认成 PR 编号', () => {
  // "22 类" and "3 个" are quantities; only 123 is a PR number.
  assert.deepEqual(parse('RecSDK 123 22类问题 检视一下'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [123],
  })
  // "v2.3.4" is a version; 77 is the PR number.
  assert.deepEqual(parse('RecSDK v2.3.4 77 检视'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [77],
  })
  // "3 个 PR" is a count, not a PR number.
  const counted = parse('RecSDK 的 3 个 PR 加分')
  assert.equal(counted.ok, false)
  assert.match(counted.error, /没有识别到 PR 编号/)
  // Deduplicate repeated numbers, preserving order.
  assert.deepEqual(parse('RecSDK 77 88 77 检视'), {
    ok: true, intent: 'review', repo: 'Ascend/RecSDK', numbers: [77, 88],
  })
})

test('“719到743” 这样的范围会展开为闭区间的全部 PR，而不是只取两个端点', () => {
  const result = parse('fbgemm-ascend的719到743的所有pr，都加一下分，')
  assert.equal(result.ok, true)
  assert.equal(result.intent, 'lgtm')
  assert.equal(result.repo, 'Ascend/fbgemm-ascend')
  assert.equal(result.numbers.length, 25)
  assert.deepEqual(result.numbers, Array.from({ length: 25 }, (_, index) => 719 + index))

  for (const text of ['ops-rec 1-3 加分', 'ops-rec 1 ~ 3 加分', 'ops-rec 1至3 加分', 'ops-rec 1—3 加分', 'ops-rec PR 1 to 3 review', 'ops-rec #1-#3 加分']) {
    const parsed = parse(text)
    assert.equal(parsed.ok, true, text)
    assert.deepEqual(parsed.numbers, [1, 2, 3], text)
  }

  // Ranges can be mixed with individual numbers; order and dedupe are stable.
  const mixed = parse('ops-rec 1到3、8、2 检视')
  assert.deepEqual(mixed.numbers, [1, 2, 3, 8])
})

test('范围指令的边界：数量词不当范围、日期不当范围、倒序和超大范围拒绝', () => {
  const counted = parse('ops-rec 2到3个PR 加分')
  assert.equal(counted.ok, false)
  assert.match(counted.error, /没有识别到 PR 编号/)

  // A date must not become a PR range.
  const dated = parse('ops-rec 2026-12-22 检视 5')
  assert.equal(dated.ok, true)
  assert.deepEqual(dated.numbers, [5])

  const reversed = parse('ops-rec 9到5 检视')
  assert.equal(reversed.ok, false)
  assert.match(reversed.error, /起点大于终点/)

  const huge = parse('ops-rec 1到200 检视')
  assert.equal(huge.ok, false)
  assert.match(huge.error, /共 200 个 PR.*最多 100/)

  // 100 PRs is the largest single command; 101 is rejected rather than truncated.
  assert.equal(parse('ops-rec 1到100 检视').numbers.length, 100)
  assert.equal(parse('ops-rec 1到101 检视').ok, false)
})
