import { splitRequirements as splitByRules, splitBackground } from './split.js'
import { organizeText, hasUsableModel } from './organize.js'

export const name = 'dsh-batch-requirements'

export function apply(ctx) {
  const log = (level, msg, meta = {}) => {
    const timestamp = new Date().toISOString()
    const prefix = '[dsh-batch-requirements]'
    console[level](`${timestamp} ${prefix} ${msg}`, meta)
  }

  log('log', 'Plugin loaded')

  // Shared state — lives outside both inject scopes.
  const state = {
    sessions: null, // engine-side sessionController
    llm: null, // engine-side llm service, used by "整理格式"
    input: '',
    entries: [], // array of strings
    background: '',
    provider: '',
    model: '',
    effort: '',
    running: false,
    progress: { done: 0, total: 0 },
    error: '',
    models: [],
    organizing: false,
    formatted: null, // { background, items, model } from the model
  }

  const MAX_ENTRIES = 40
  const MAX_PREVIEW = 8 // preview rows kept in the fixed-slot area

  // Pull a field's new text out of whatever shape the App sent.
  function fieldText(event) {
    const v = event?.value
    if (v == null) return null
    if (typeof v === 'string') return v
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    if (Array.isArray(v)) return null
    if (typeof v === 'object') {
      for (const key of ['value', 'text', 'input']) {
        if (typeof v[key] === 'string') return v[key]
      }
    }
    return null
  }

  function fieldBind(event) {
    const v = event?.value
    if (v == null || typeof v !== 'object') return null
    return typeof v.bind === 'string' ? v.bind : null
  }

  // A form submit carries every bound field: { values: { "data.input": "..." } }.
  function formValues(event) {
    const v = event?.value
    if (v == null || typeof v !== 'object') return null
    const values = v.values
    return values && typeof values === 'object' && !Array.isArray(values) ? values : null
  }

  function pickValue(values, bind) {
    if (!values) return null
    if (typeof values[bind] === 'string') return values[bind]
    const bare = bind.replace(/^data\./, '')
    if (typeof values[bare] === 'string') return values[bare]
    return null
  }

  // The best available text for a field: the form snapshot wins, then onChange, then state.
  function currentText(event, bind, fallback) {
    const fromForm = pickValue(formValues(event), bind)
    if (fromForm != null) return fromForm
    const fromEvent = fieldText(event)
    if (fromEvent != null) return fromEvent
    return fallback
  }

  // Panel view - desktop-like compact version
  function renderView(scope, caps, s) {
    const zh = !String(caps.locale).startsWith('en')
    const children = []

    // Input form with split button - compact
    children.push({
      type: 'form',
      submit: 'split',
      submitLabel: zh ? '拆分' : 'Split',
      children: [
        {
          type: 'textField',
          label: zh ? '需求内容' : 'Requirements',
          bind: 'data.input',
          value: { $: 'data.input' },
          placeholder: zh ? '第一点：登录支持手机号\n第二点：订单列表加导出\n第三点：首页加数据看板' : '1. Phone login\n2. Export orders\n3. Dashboard',
          multiline: true,
          maxLines: 4,
          onChange: 'inputChanged',
        },
      ],
    })

    // Toolbar: horizontal chips group (chips require label)
    children.push({
      type: 'chips',
      label: zh ? '操作' : 'Actions',
      bind: 'data.toolbarAction',
      options: [
        { label: zh ? '清空' : 'Clear', value: 'clear' },
        { label: zh ? '整理格式' : 'Organize', value: 'organize' },
        { label: zh ? '拆分' : 'Split', value: 'split' },
        { label: zh ? '全部开跑' : 'Run All', value: 'run' },
      ],
      onChange: 'toolbarAction',
      style: 'compact',
    })

    // Model picker row - compact
    children.push({
      type: 'row',
      style: { gap: 'S', padding: 'S' },
      children: [
        {
          type: 'select',
          label: zh ? '模型' : 'Model',
          bind: 'data.modelValue',
          value: { $: 'data.modelValue' },
          options: s.models.length > 0
            ? s.models.map((m) => ({ label: m.label, value: `${m.provider}::${m.model}` }))
            : [{ label: zh ? '加载模型中...' : 'Loading models...', value: '__loading__' }],
          disabled: s.models.length === 0,
          onChange: 'modelChanged',
        },
        {
          type: 'select',
          label: zh ? '强度' : 'Effort',
          bind: 'data.effort',
          value: { $: 'data.effort' },
          options: (() => {
            const m = s.models.find((x) => x.provider === s.provider && x.model === s.model)
            return m?.efforts?.map((e) => ({ label: e, value: e })) ?? (s.models.length > 0 ? [] : [{ label: zh ? '加载中...' : 'Loading...', value: '__loading__' }])
          })(),
          disabled: s.models.length === 0,
          onChange: 'effortChanged',
        },
      ],
    })

    // Organized result (compact)
    if (s.formatted) {
      children.push({
        type: 'callout',
        text: state.formatted ? `大模型整理 · ${state.formatted.model ?? ''} · ${state.formatted.items.length} 条` : '',
        tone: 'info',
      })
      children.push({
        type: 'text',
        text: { $: 'data.formattedBody' },
        style: { size: 'caption' },
      })
      children.push({
        type: 'actions',
        style: 'compact',
        items: [{ label: zh ? '采用整理结果' : 'Use this result', action: 'applyFormatted', style: 'primary' }],
      })
    }
    if (s.organizing) {
      children.push({ type: 'progress', value: 0, max: 100, label: zh ? '正在整理…' : 'Organizing…' })
    }

    // Entries as compact list
    if (s.entries.length > 0) {
      const entryItems = s.entries.map((text, i) => ({
        title: zh ? `第 ${i + 1} 条` : `Entry ${i + 1}`,
        subtitle: text.length > 80 ? text.slice(0, 80) + '…' : text,
        trailing: text.length > 80 ? '…' : '',
        action: `entry${i}Preview`,
      }))
      children.push({
        type: 'list',
        items: entryItems,
      })
      children.push({
        type: 'actions',
        style: 'compact',
        items: [
          { label: zh ? '+ 加一条' : '+ Add one', action: 'add' },
          ...s.entries.map((_, i) => ({ label: zh ? `删 ${i + 1}` : `Del ${i + 1}`, action: `remove-${i}`, style: 'plain' })),
        ],
      })

      // Model picker (compact inline) - only show if not already shown above
      if (s.models.length > 0 && !state.model) {
        children.push({
          type: 'row',
          style: 'compact',
          children: [
            {
              type: 'select',
              label: zh ? '模型' : 'Model',
              bind: 'data.modelValue',
              value: { $: 'data.modelValue' },
              options: s.models.map((m) => ({ label: m.label, value: `${m.provider}::${m.model}` })),
              onChange: 'modelChanged',
              style: 'compact',
            },
            {
              type: 'select',
              label: zh ? '强度' : 'Effort',
              bind: 'data.effort',
              value: { $: 'data.effort' },
              options: (() => { const m = s.models.find((x) => x.provider === s.provider && x.model === s.model); return m?.efforts?.map((e) => ({ label: e, value: e })) ?? [] })(),
              onChange: 'effortChanged',
              style: 'compact',
            },
          ],
        })
      }

      // Run button at bottom (compact)
      if (s.running) {
        children.push({
          type: 'progress',
          value: s.progress.done,
          max: s.progress.total,
          label: zh ? `正在开跑 ${s.progress.done}/${s.progress.total}…` : `Running ${s.progress.done}/${s.progress.total}…`,
        })
      } else {
        children.push({
          type: 'actions',
          style: 'compact',
          items: [{ label: zh ? '全部开跑' : 'Run All', action: 'run', style: 'primary' }],
        })
      }
    } else if (s.models.length > 0) {
      // Before splitting, show model picker only
      children.push({
        type: 'row',
        style: 'compact',
        children: [
          {
            type: 'select',
            label: zh ? '模型' : 'Model',
            bind: 'data.modelValue',
            value: { $: 'data.modelValue' },
            options: s.models.map((m) => ({ label: m.label, value: `${m.provider}::${m.model}` })),
            onChange: 'modelChanged',
            style: 'compact',
          },
        ],
      })
    }

    if (s.error) {
      children.push({ type: 'callout', text: s.error, tone: 'bad' })
    }

    return { v: 2, type: 'stack', title: zh ? '批量需求' : 'Batch Requirements', children }
  }

  function emitData(emit) {
    const data = {
      input: state.input,
      background: state.background,
      provider: state.provider,
      model: state.model,
      modelValue: state.provider && state.model ? `${state.provider}::${state.model}` : '',
      effort: state.effort,
      running: state.running,
      organizing: state.organizing,
      progress: state.progress,
      error: state.error,
      models: state.models,
      ...formattedSlots(state.formatted),
    }
    state.entries.forEach((text, i) => { data[`entry${i}`] = text })
    emit(data)
  }

  // The organized answer as data slots the view binds to, so a patch can show it.
  function formattedSlots(formatted) {
    if (!formatted) return { formattedTitle: '', formattedBody: '' }
    const blocks = []
    if (formatted.background) blocks.push(`总体背景：${formatted.background}`)
    formatted.items.forEach((item, i) => blocks.push(`${i + 1}. ${item}`))
    return {
      formattedTitle: `大模型整理结果（${formatted.model ?? ''}），共 ${formatted.items.length} 条`,
      formattedBody: blocks.join('\n'),
    }
  }

  // A patch must use the same flat keys the view binds to.
  function entryPatch(extra = {}) {
    const patch = { ...extra }
    state.entries.forEach((text, i) => { patch[`entry${i}`] = text })
    return patch
  }

  // Load the model catalog from the engine
  async function loadModels(emit) {
    if (!state.sessions) return
    try {
      log('log', 'loading model catalog')
      const catalog = await state.sessions.modelCatalog()
      const flat = []
      for (const group of catalog?.groups ?? []) {
        for (const m of group.models ?? []) {
          flat.push({
            provider: group.id,
            providerName: group.name ?? group.id,
            model: m.id,
            label: `${group.name ?? group.id} · ${m.id}`,
            efforts: (m.reasoning?.efforts ?? []).map((e) => e.id),
          })
        }
      }
      state.models = flat
      log('log', 'model catalog loaded', { count: flat.length })
      if (flat.length > 0 && !state.model) {
        const nemo = flat.find((m) => m.model.toLowerCase().includes('nemotron'))
        const pick = nemo ?? flat[0]
        state.provider = pick.provider
        state.model = pick.model
        state.effort = pick.efforts[0] ?? ''
      }
    } catch (e) {
      log('error', 'model catalog failed', { error: String(e), stack: e.stack })
      state.error = `读取模型列表失败：${e.message}`
    }
    emitData(emit)
  }

  // ---- Native UI registration (bridge host only) ----
  ctx.inject(['dshGo'], (injectedCtx) => {
    log('log', 'dshGo injected successfully')

    const actions = {
      // The main requirements textarea.
      inputChanged: (scope, event) => {
        const text = fieldText(event)
        if (text == null) return { patch: { input: state.input } }
        state.input = text
        return { patch: { input: text } }
      },
      // Rule-based split: instant, no model involved.
      split: async (scope, event) => {
        log('log', 'split invoked', { eventValue: JSON.stringify(event?.value) })
        const text = String(currentText(event, 'data.input', state.input)).trim()
        if (!text) return { toast: '先粘贴需求内容' }
        state.input = text
        const raw = splitByRules(text).slice(0, MAX_ENTRIES)
        const { background, items } = splitBackground(raw)
        state.background = background
        state.entries = items
        state.error = ''
        log('log', 'split done', { entries: state.entries.length, background: background.length })
        // The entry list changes the view's shape, so the App must re-render it.
        return { refresh: true, patch: entryPatch({ input: state.input, background, error: '' }) }
      },
      clear: () => {
        state.input = ''
        state.entries = []
        state.background = ''
        state.formatted = null
        state.error = ''
        return { refresh: true, patch: { input: '', background: '', error: '', formattedTitle: '', formattedBody: '' } }
      },
      add: () => {
        if (state.entries.length >= MAX_ENTRIES) return { toast: `最多 ${MAX_ENTRIES} 条` }
        state.entries = [...state.entries, '']
        return { refresh: true, patch: entryPatch() }
      },
      modelChanged: (scope, event) => {
        const raw = fieldText(event)
        if (raw == null) return { patch: { modelValue: state.provider ? `${state.provider}::${state.model}` : '' } }
        const idx = raw.indexOf('::')
        state.provider = raw.slice(0, idx)
        state.model = raw.slice(idx + 2)
        const picked = state.models.find((m) => m.provider === state.provider && m.model === state.model)
        state.effort = picked?.efforts?.[0] ?? ''
        return { patch: { provider: state.provider, model: state.model, modelValue: raw, effort: state.effort } }
      },
      effortChanged: (scope, event) => {
        const raw = fieldText(event)
        if (raw == null) return { patch: { effort: state.effort } }
        state.effort = raw
        return { patch: { effort: raw } }
      },
      // The model picker's own form submit.
      applyModel: (scope, event) => {
        const raw = currentText(event, 'data.modelValue', '')
        if (raw) {
          const idx = raw.indexOf('::')
          state.provider = raw.slice(0, idx)
          state.model = raw.slice(idx + 2)
          const picked = state.models.find((m) => m.provider === state.provider && m.model === state.model)
          state.effort = picked?.efforts?.[0] ?? ''
        }
        const effort = pickValue(formValues(event), 'data.effort')
        if (effort) state.effort = effort
        return { patch: { provider: state.provider, model: state.model, modelValue: raw, effort: state.effort } }
      },
      // Take the model's organized answer as the batch's items.
      applyFormatted: () => {
        if (!state.formatted) return { toast: '还没有整理结果' }
        state.background = state.formatted.background
        state.entries = state.formatted.items.slice(0, MAX_ENTRIES)
        state.error = ''
        return { refresh: true, patch: entryPatch({ background: state.background, error: '' }) }
      },
      // Organize with the model: a slow call, so it runs as a deferred result.
      organize: (scope, event) => {
        log('log', 'organize invoked', { eventValue: JSON.stringify(event?.value) })
        const text = String(currentText(event, 'data.input', state.input)).trim()
        if (!text) return { toast: '先粘贴需求内容' }
        if (!state.llm) return { toast: '没有可用的模型服务' }
        state.input = text
        state.organizing = true
        return {
          pending: { label: '正在整理', timeoutMs: 120_000 },
          result: async (signal) => {
            try {
              // The route is resolved now, not at load time: a provider that
              // registers after the plugin loaded is still usable now.
              const usable = await hasUsableModel(state.llm)
              if (!usable) {
                state.organizing = false
                log('warn', 'organize found no usable model route')
                return { toast: '没有可调用的模型路由', patch: { organizing: false } }
              }
              const request = {
                mode: 'format',
                text,
                wanted: {
                  ...(state.provider ? { provider: state.provider, model: state.model } : {}),
                  ...(state.effort && state.provider ? { reasoningEffort: state.effort } : {}),
                },
              }
              const outcome = await organizeText(state.llm, request)
              state.organizing = false
              if (!outcome.ok) {
                log('warn', 'organize failed', { error: outcome.error })
                return { toast: `整理失败：${outcome.error}`, patch: { organizing: false } }
              }
              state.formatted = {
                background: outcome.background,
                items: outcome.items,
                model: outcome.model ? `${outcome.model.provider} · ${outcome.model.model}` : '',
              }
              log('log', 'organize ok', { items: outcome.items.length })
              return {
                patch: { organizing: false, ...formattedSlots(state.formatted) },
                toast: `整理完成，共 ${outcome.items.length} 条，点「采用整理结果」`,
              }
            } catch (e) {
              state.organizing = false
              log('error', 'organize threw', { error: String(e), stack: e.stack })
              return { toast: `整理失败：${e?.message ?? e}`, patch: { organizing: false } }
            }
          },
        }
      },
      run: async (scope, event, signal) => {
        // The run form submits a snapshot of every entry, so edited text wins.
        const values = formValues(event)
        if (values) {
          const next = state.entries.slice()
          next.forEach((_, i) => {
            const v = pickValue(values, `data.entry${i}`)
            if (v != null) next[i] = v
          })
          state.entries = next
          const modelValue = pickValue(values, 'data.modelValue')
          if (modelValue) {
            const idx = modelValue.indexOf('::')
            state.provider = modelValue.slice(0, idx)
            state.model = modelValue.slice(idx + 2)
          }
          const effort = pickValue(values, 'data.effort')
          if (effort) state.effort = effort
        }
        log('log', 'run invoked', { entries: state.entries.length, provider: state.provider, model: state.model })

        if (state.entries.length === 0) return { toast: '没有可运行的条目' }
        if (!state.sessions) return { toast: '会话服务不可用，请重启引擎' }
        if (!state.provider || !state.model) return { toast: '请先选择模型' }

        state.running = true
        state.progress = { done: 0, total: state.entries.length }
        state.error = ''

        const results = []
        const background = state.background
          || state.input
            .split('\n')
            .filter((l) => {
              const t = l.trim()
              if (!t) return false
              return !/^(第\s*[一二三四五六七八九十百千0-9]{1,4}\s*(?:[点条项章节个种类]|[、，,.．:：])|[一二三四五六七八九十百]{1,3}\s*[、.．:：]|[\d（(【①②③④⑤⑥⑦⑧⑨⑩]|\d+[.)、．:：]|[（(]\s*\d+\s*[）)]|\[\s*\d+\s*\]|[-*•·+]\s|#{2,6}\s|【)/.test(t)
            })
            .join('\n')
            .trim()

        // Bounded concurrency: at most 4 sessions are created at the same time.
        const CONCURRENCY = 4
        const buildPrompt = (i) => `【批量需求 第 ${i + 1}/${state.entries.length} 条】

总体背景：
${background}

本批共 ${state.entries.length} 条需求，本条是第 ${i + 1} 条。
请在整批需求的框架下完成本条；只做本条，不要重复实现其他条目。

全批需求一览：
${state.entries.map((t, idx) => `${idx === i ? '👉' : '  '} ${idx + 1}. ${String(t).split('\n')[0]}`).join('\n')}

本条需求：
${state.entries[i]}`

        const dispatchOne = async (i) => {
          const prompt = buildPrompt(i)
          try {
            const created = await state.sessions.create({})
            const sessionId = created.sessionId
            await state.sessions.selectModel({
              sessionId,
              provider: state.provider,
              model: state.model,
              ...(state.effort ? { reasoningEffort: state.effort } : {}),
            })
            await state.sessions.prompt({
              requestId: `batch-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`,
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: prompt }],
            }, new AbortController().signal)
            results.push({ ok: true, sessionId })
            log('log', 'entry dispatched', { index: i + 1, sessionId })
          } catch (e) {
            log('error', 'entry failed', { index: i + 1, error: String(e), stack: e.stack })
            results.push({ ok: false, index: i + 1, error: String(e?.message ?? e) })
          }
          state.progress.done += 1
        }

        let cursor = 0
        const workers = Array.from({ length: Math.min(CONCURRENCY, state.entries.length) }, async () => {
          while (cursor < state.entries.length) {
            if (signal?.aborted) return
            const i = cursor++
            await dispatchOne(i)
          }
        })
        await Promise.all(workers)

        state.running = false
        const ok = results.filter((r) => r.ok).length
        const failed = results.filter((r) => !r.ok).length
        state.error = failed > 0
          ? `成功 ${ok} 个，失败 ${failed} 个：${results.filter((r) => !r.ok).map((r) => `第 ${r.index} 条 ${r.error}`).join('；')}`
          : `已开出 ${ok} 个会话`

        return { patch: { running: false, progress: state.progress, error: state.error } }
      },
    }

    // Pre-register per-entry handlers so each textarea owns a stable action id.
    for (let i = 0; i < MAX_ENTRIES; i++) {
      actions[`entry${i}Changed`] = (scope, event) => {
        const text = fieldText(event)
        if (text == null) return { patch: entryPatch() }
        const next = state.entries.slice()
        next[i] = text
        state.entries = next
        return { patch: entryPatch() }
      }
      actions[`remove-${i}`] = (scope, event) => {
        state.entries = state.entries.filter((_, idx) => idx !== i)
        return { refresh: true, patch: entryPatch() }
      }
    }

    // One handler for every bound field, so a payload can be routed by its bind path
    // even when the App does not tell us which field fired.
    actions.fieldChanged = (scope, event) => {
      const bind = fieldBind(event)
      const text = fieldText(event)
      if (bind == null || text == null) return { patch: {} }
      if (bind === 'data.input') {
        state.input = text
        return { patch: { input: text } }
      }
      const m = /^data\.entry(\d+)$/.exec(bind)
      if (m) {
        const idx = Number(m[1])
        if (idx < state.entries.length) {
          const next = state.entries.slice()
          next[idx] = text
          state.entries = next
          return { patch: entryPatch() }
        }
      }
      if (bind === 'data.modelValue') {
        const sep = text.indexOf('::')
        state.provider = text.slice(0, sep)
        state.model = text.slice(sep + 2)
        const picked = state.models.find((x) => x.provider === state.provider && x.model === state.model)
        state.effort = picked?.efforts?.[0] ?? ''
        return { patch: { provider: state.provider, model: state.model, modelValue: text, effort: state.effort } }
      }
      if (bind === 'data.effort') {
        state.effort = text
        return { patch: { effort: text } }
      }
      return { patch: {} }
    }
    // Handle toolbar actions from chips component
    toolbarAction: (scope, event) => {
      const action = fieldText(event)
      if (!action) return { toast: '未知操作' }
      // Delegate to existing handlers
      if (action === 'clear') return actions.clear(scope, event)
      if (action === 'organize') return actions.organize(scope, event)
      if (action === 'split') return actions.split(scope, event)
      if (action === 'run') return actions.run(scope, event)
      return { toast: `未知操作: ${action}` }
    },

    injectedCtx.dshGo.panel('batch', {
      view: (scope, caps) => renderView(scope, caps, state),
      data: (scope, emit, caps) => {
        if (state.models.length === 0 && state.sessions) {
          loadModels(emit)
        } else {
          emitData(emit)
        }
        return () => {}
      },
      actions,
    })

    // Composer capsule -> open panel
    injectedCtx.dshGo.on('open', () => ({ open: 'panel:batch' }))

    log('log', 'All handlers registered')
  })

  // ---- Engine-side session controller (present only on the engine host) ----
  ctx.inject(['sessionController'], (injectedCtx) => {
    state.sessions = injectedCtx.sessionController
    log('log', 'sessionController injected', { available: typeof state.sessions.create })
  })

  // ---- Engine-side llm service, used by "整理格式" ----
  ctx.inject(['llm'], (injectedCtx) => {
    state.llm = injectedCtx.llm
    log('log', 'llm service injected')
  })
}
