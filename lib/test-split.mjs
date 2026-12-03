/**
 * Standalone check of the rule splitter used by the native plugin.
 *
 * The splitter lives in split.js so it can be exercised without the bridge;
 * any change to it must be mirrored here and re-run.
 *
 * Run: node lib/test-split.mjs
 */

import { splitRequirements, splitBackground } from './split.js'

const cases = [
  {
    name: '阿拉伯数字编号 1. 2.',
    input: ['1. 支持手机号登录', '2. 订单列表加上导出 CSV', '3. 首页加一个数据看板'].join('\n'),
    expect: 3,
    check: (out) => out[0] === '支持手机号登录' && out[2] === '首页加一个数据看板',
  },
  {
    name: '中文顿号编号 一、二、',
    input: ['一、登录方式要支持手机号', '二、订单支持导出', '三、首页要数据看板'].join('\n'),
    expect: 3,
    check: (out) => out[0] === '登录方式要支持手机号',
  },
  {
    name: '括号编号 （1）（2）',
    input: ['（1）支持微信登录', '（2）支持手机号登录'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '短横线项目符号',
    input: ['- 登录要支持手机号', '- 订单要能导出', '- 首页要数据看板'].join('\n'),
    expect: 3,
    check: (out) => out[1] === '订单要能导出',
  },
  {
    name: '空行分段（无任何标记）',
    input: ['第一条需求说明。', '', '第二条需求说明。', '', '第三条需求说明。'].join('\n'),
    expect: 3,
    check: () => true,
  },
  {
    name: '编号项下带子行：子行留在同一条',
    input: ['1. 登录改造', '   还要兼容老账号', '2. 订单导出'].join('\n'),
    expect: 2,
    check: (out) => out[0].includes('还要兼容老账号') && out[0].startsWith('登录改造'),
  },
  {
    name: '开头问候语保留为独立一条',
    input: ['下面是本轮需求：', '', '1. 登录改造', '2. 订单导出'].join('\n'),
    expect: 3,
    check: (out) => out[0] === '下面是本轮需求：',
  },
  {
    name: '单段落无标记不拆分',
    input: '把登录改成手机号加验证码，顺手把首页文案改一下。',
    expect: 1,
    check: (out) => out.length === 1,
  },
  {
    name: '空输入',
    input: '   \n  \n',
    expect: 0,
    check: (out) => out.length === 0,
  },
  {
    name: '中文序数带量词 第一点：',
    input: ['第一点：登录支持手机号', '第二点：订单列表加导出', '第三点：首页加看板'].join('\n'),
    expect: 3,
    check: (out) => out[0] === '第一点：登录支持手机号',
  },
  {
    name: '中文序数带量词 第一条',
    input: ['第一条 登录支持手机号', '第二条 订单列表加导出'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '中文序数无量词 第一：',
    input: ['第一：登录支持手机号', '第二：订单列表加导出'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '中文序数无量词 第一、',
    input: ['第一、登录支持手机号', '第二、订单列表加导出'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '中文序数无量词 第一，',
    input: ['第一，登录支持手机号', '第二，订单列表加导出'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '中文序数无量词 第一.',
    input: ['第一.登录支持手机号', '第二.订单列表加导出'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '第三项、',
    input: ['第三项、首页加看板'].join('\n'),
    expect: 1,
    check: () => true,
  },
  {
    name: '第四章',
    input: ['第四章 文档说明'].join('\n'),
    expect: 1,
    check: () => true,
  },
  {
    name: '带圈数字 ①②③',
    input: ['①登录', '②订单', '③首页'].join('\n'),
    expect: 3,
    check: () => true,
  },
  {
    name: '标题 ##',
    input: ['## 登录', '## 订单'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '方括号标签 【登录】',
    input: ['【登录】支持手机号', '【订单】支持导出'].join('\n'),
    expect: 2,
    check: () => true,
  },
  {
    name: '一行挤着写 第一、A；第二、B；第三、C',
    input: '第一、登录改造；第二、订单导出；第三、首页看板',
    expect: 3,
    check: () => true,
  },
  {
    name: '不误拆：正文里的带圈字符',
    input: ['第①步和第②步都要做'].join('\n'),
    expect: 1,
    check: () => true,
  },
  {
    name: '不误拆：正文里提到序数',
    input: ['这个方案排在第一位，第二件事以后再说'].join('\n'),
    expect: 1,
    check: () => true,
  },
  {
    name: '不误拆：只有序数没有内容',
    input: ['写了第一、第二、第三这几项'].join('\n'),
    expect: 1,
    check: () => true,
  },
]

let failed = 0
for (const testCase of cases) {
  const out = splitRequirements(testCase.input)
  const countOk = out.length === testCase.expect
  const checkOk = countOk && testCase.check(out)
  if (!checkOk) {
    failed += 1
    console.error(`FAIL  ${testCase.name}`)
    console.error(`      expected ${testCase.expect} entries, got ${out.length}`)
    console.error(`      ${JSON.stringify(out)}`)
  }
}

// The background extraction: a prose lead-in is the background, not an item.
const withBackground = splitRequirements('这是服装生产管理系统的改造。\n\n第一点：登录支持手机号\n第二点：订单列表加导出')
const split = splitBackground(withBackground)
if (split.background !== '这是服装生产管理系统的改造。' || split.items.length !== 2) {
  failed += 1
  console.error('FAIL  总体背景提取')
  console.error(`      ${JSON.stringify(split)}`)
}

console.log(`${cases.length + 1} 个用例，${failed} 个失败`)
process.exit(failed === 0 ? 0 : 1)
