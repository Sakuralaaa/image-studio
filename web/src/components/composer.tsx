import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowUp, BookOpen, BookmarkPlus, Check, ChevronDown, Eraser, Eye, Plus, SlidersHorizontal, Settings2, X, Sparkles } from 'lucide-react'
import { api, type Job, type Params, type PromptItem } from '../api'
import { useStore } from '../store'
import { extractVars } from '../data/snippets'
import { valueLabel } from '../labels'
import { Pop, Spinner } from './ui'
import { ParamControls, normalizeParams, paramSummary, sizeLabel } from './params'
import { RefThumbs, useRefUpload } from './refs'
import { StylePill } from './styles'
import { PromptEditModal } from './market'

const paramNames: Record<string, string> = { aspect: '比例', size: '尺寸', resolution: '分辨率', quality: '质量', n: '张数', format: '格式', compression: '压缩', background: '背景', moderation: '审核' }
const showVal = (k: string, v: any) => (v === undefined || v === '' ? '不设置' : k === 'size' ? sizeLabel(String(v)) : k === 'n' ? `${v} 张` : k === 'compression' ? `${v}%` : valueLabel(k, String(v)))

/** 切换模型前后参数的变化，用于提示 */
export function paramChanges(a: Params, b: Params) {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])) as (keyof Params)[]
  const has = (v: any) => v !== undefined && v !== ''
  return keys.filter(k => String(a[k] ?? '') !== String(b[k] ?? '')).map(k => {
    const name = paramNames[k] || k
    if (!has(b[k])) return `${name} ${showVal(k, a[k])} 不支持`
    if (!has(a[k])) return `${name}设为 ${showVal(k, b[k])}`
    return `${name} ${showVal(k, a[k])} → ${showVal(k, b[k])}`
  })
}

function resetText(ms?: number) {
  if (!ms) return ''
  const d = new Date(ms)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const left = ms - Date.now()
  const h = Math.floor(left / 3600e3), m = Math.max(1, Math.round((left % 3600e3) / 60e3))
  const day = new Date().toDateString() === d.toDateString() ? '今天' : '明天'
  return `${day} ${hm} 重置（还有 ${h > 0 ? `${h} 小时 ` : ''}${m} 分钟）`
}

export function Composer({ onJob }: { onJob: (j: Job) => void }) {
  const { channels, composer, setComposer, finalPrompt, toast, openMarket, go, isAdmin, quota, reloadMe, extractStyle, styles } = useStore()
  const channel = channels.find(c => c.id === composer.channelId)
  const [submitting, setSubmitting] = useState(false)
  const [pop, setPop] = useState<'' | 'model' | 'params' | 'quota'>('')
  const [over, setOver] = useState(false)
  const [preview, setPreview] = useState(false)
  const [saveEdit, setSaveEdit] = useState<Partial<PromptItem> | null>(null)
  const modelRef = useRef<HTMLButtonElement>(null)
  const paramRef = useRef<HTMLButtonElement>(null)
  const quotaRef = useRef<HTMLButtonElement>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const chRefMax = channel ? (channel.caps.refs?.mode === 'off' ? 0 : channel.caps.refs?.max || 0) : 0
  const style = styles.find(s => s.id === composer.styleId)
  // 附风格源图时它占一个参考图位置
  const styleRefOn = !!(style?.source && composer.styleRef && chRefMax > 0)
  const refMax = Math.max(0, chRefMax - (styleRefOn ? 1 : 0))
  const up = useRefUpload(composer.refs, refs => setComposer({ refs }), refMax)
  const vars = useMemo(() => extractVars(composer.text), [composer.text])
  const extra = Math.max(0, composer.refs.length - refMax) // 超出上限、不会发送的参考图

  // 渠道 / 模型切换时修正参数：尽量按用户选过的值恢复，变了什么就提示什么
  const lastKey = useRef('')
  useEffect(() => {
    if (!channel) return
    const key = `${channel.id}|${composer.model}`
    const switched = lastKey.current !== '' && lastKey.current !== key
    lastKey.current = key
    const p = normalizeParams(channel, { ...composer.params, ...(composer.wanted || {}) })
    const model = channel.models.includes(composer.model) ? composer.model : channel.models[0] || ''
    const changes = paramChanges(composer.params, p)
    if (changes.length || model !== composer.model) setComposer({ params: p, model })
    if (switched && changes.length) toast(`已换成 ${model}：${changes.join('，')}`, 'info', { ms: 5000 })
  }, [channel?.id, channel?.caps, composer.model])

  // 参考图续期：输入框里的参考图在用就不会被清理；已失效的移除并提示
  useEffect(() => {
    const touch = () => {
      const ids = composer.refs.map(r => r.id)
      if (!ids.length) return
      api<{ missing: number[] }>('/api/refs/touch', { body: { ids } }).then(res => {
        if (!res.missing.length) return
        setComposer(c => ({ refs: c.refs.filter(r => !res.missing.includes(r.id)) }))
        toast(`${res.missing.length} 张参考图已过期，已从输入框移除`, 'info')
      }).catch(() => {})
    }
    touch()
    const t = setInterval(touch, 30 * 60e3)
    return () => clearInterval(t)
  }, [composer.refs.map(r => r.id).join(',')])

  // 文本框自动增高
  useLayoutEffect(() => {
    const el = ta.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = Math.min(200, Math.max(40, el.scrollHeight)) + 'px'
  }, [composer.text])

  // 把面板高度写进 CSS 变量，页面据此留白
  useLayoutEffect(() => {
    const el = dock.current
    if (!el) return
    const set = () => document.documentElement.style.setProperty('--dock-h', el.offsetHeight + 'px')
    set()
    const ro = new ResizeObserver(set)
    ro.observe(el)
    return () => { ro.disconnect(); document.documentElement.style.removeProperty('--dock-h') }
  }, [])

  const body = () => ({ channel_id: channel!.id, model: composer.model, prompt: finalPrompt, params: composer.params, refs: composer.refs.slice(0, refMax).map(r => r.id), style_id: style?.id || 0, style_ref: styleRefOn })

  const submit = async () => {
    if (!channel) { if (isAdmin) { toast('请先添加渠道', 'info'); go('settings') } else toast('暂无可用模型', 'info'); return }
    if (!finalPrompt.trim()) { toast('先写点提示词', 'info'); ta.current?.focus(); return }
    if (extra > 0) { toast(refMax ? `参考图超过上限：当前模型最多 ${refMax} 张，请先移除 ${extra} 张` : '当前模型不支持参考图，请先移除参考图或换个模型', 'err'); return }
    setSubmitting(true)
    try {
      const job = await api<Job>('/api/jobs', { body: body() })
      onJob(job)
      setPop('')
      reloadMe()
    } catch (e: any) { toast(e.message, 'err'); reloadMe() }
    finally { setSubmitting(false) }
  }

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit() } }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  })

  const addRef = () => {
    if (!channel) return
    if (!chRefMax) { toast(`${composer.model || '当前模型'} 不支持参考图，换个支持的模型即可添加`, 'info'); return }
    if (!refMax) { toast('风格源图已占用唯一的参考图位置', 'info'); return }
    if (composer.refs.length >= refMax) { toast(`已达上限：当前模型最多 ${refMax} 张参考图`, 'info'); return }
    up.pick()
  }
  const addState = !chRefMax ? '当前模型不支持参考图' : composer.refs.length >= refMax ? `参考图已满 ${composer.refs.length}/${refMax}` : `添加参考图 ${composer.refs.length}/${refMax}`

  const hasText = !!(composer.text || composer.chips.length)
  const qShort = quota && !quota.unlimited ? `${quota.remaining}/${quota.limit + quota.bonus}` : ''
  return (
    <div className="dock" ref={dock}>
      <div className={`cbar ${over ? 'is-over' : ''}`}
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true) } }}
        onDragLeave={() => setOver(false)}
        onDrop={e => { e.preventDefault(); setOver(false); up.add(Array.from(e.dataTransfer.files)) }}>
        {(composer.refs.length > 0 || up.busy > 0) && (
          <div className="cbar-refs">
            <RefThumbs refs={composer.refs} busy={up.busy} cut={refMax} onChange={refs => setComposer({ refs })} onExtract={r => extractStyle({ refId: r.id, preview: r.url })} />
            {chRefMax > 0 && <span className="cbar-refcount">{Math.min(composer.refs.length, refMax)}/{refMax}{styleRefOn ? ' · 风格源图占 1 张' : ''}</span>}
          </div>
        )}
        {extra > 0 && (
          <div className="cbar-warn" role="alert">
            <AlertTriangle size={14} />
            <span>{refMax ? `当前模型最多 ${refMax} 张参考图，标灰的 ${extra} 张不会发送` : `${composer.model} 不支持参考图，这 ${extra} 张不会发送`}</span>
            <button className="btn btn-sm btn-ghost" onClick={() => setComposer(c => ({ refs: c.refs.slice(0, refMax) }))}>{refMax ? '移除多余' : '移除参考图'}</button>
          </div>
        )}
        {composer.chips.length > 0 && (
          <div className="cbar-chips">
            {composer.chips.map(c => (
              <span key={c} className="chip is-picked">{c}
                <button onClick={() => setComposer(s => ({ chips: s.chips.filter(x => x !== c) }))} aria-label="移除"><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        {vars.length > 0 && (
          <div className="cbar-vars">
            {vars.map(v => (
              <label key={v} className="var">
                <span>{v}</span>
                <input value={composer.vars[v] || ''} placeholder={v} onChange={e => setComposer(s => ({ vars: { ...s.vars, [v]: e.target.value } }))} />
              </label>
            ))}
          </div>
        )}
        <div className="cbar-main">
          <button className={`cbar-add ${!chRefMax || composer.refs.length >= refMax ? 'is-disabled' : ''}`} onClick={addRef} aria-label={addState} title={addState}><Plus size={20} /></button>
          <textarea ref={ta} className="cbar-input" rows={1} value={composer.text} placeholder="描述你想要的画面，或添加参考图进行编辑"
            onChange={e => setComposer({ text: e.target.value })} />
        </div>
        <div className="cbar-tools">
          <button ref={modelRef} className={`pill pill-model ${pop === 'model' ? 'is-open' : ''}`} onClick={() => setPop(p => (p === 'model' ? '' : 'model'))} aria-label={`模型：${composer.model || '未选择'}`}>
            <Sparkles size={14} /><span className="pill-text">{composer.model || '选择模型'}</span><ChevronDown size={14} />
          </button>
          <button className="pill pill-icon" onClick={() => openMarket({ tab: 'market' })} aria-label="提示词"><BookOpen size={14} /><span className="pill-text hide-xs">提示词</span></button>
          <StylePill value={style?.id ?? null} styleRef={composer.styleRef} refSupported={chRefMax > 0} onChange={(id, ref) => setComposer({ styleId: id, styleRef: ref })} />
          <button ref={paramRef} className={`pill pill-params ${pop === 'params' ? 'is-open' : ''}`} onClick={() => setPop(p => (p === 'params' ? '' : 'params'))} aria-label="参数">
            <SlidersHorizontal size={14} /><span className="pill-text">{paramSummary(channel, composer.params)}</span>
          </button>
          <span className="grow" />
          {quota && !quota.unlimited && (
            <button ref={quotaRef} className={`quota-left ${quota.remaining <= 0 ? 'is-out' : ''}`} onClick={() => setPop(p => (p === 'quota' ? '' : 'quota'))} aria-label="今日额度">
              <span className="hide-xs">剩 </span>{qShort}
            </button>
          )}
          <button className="send" onClick={submit} disabled={submitting} aria-label="生成" title="生成（⌘↵）">
            {submitting ? <Spinner size={14} /> : <ArrowUp size={18} strokeWidth={2.4} />}
          </button>
        </div>
        {hasText && (
          <div className="cbar-foot">
            <button className={`cbar-link ${preview ? 'is-on' : ''}`} onClick={() => setPreview(v => !v)} aria-expanded={preview}><Eye size={14} />发送预览<ChevronDown size={14} className="cbar-caret" /></button>
            <span className="grow" />
            <button className="cbar-link" onClick={() => setSaveEdit({ title: '', content: [composer.text.trim(), ...composer.chips].filter(Boolean).join('，'), tags: [] })}><BookmarkPlus size={14} />存为提示词</button>
            <button className="cbar-link" onClick={() => setComposer({ text: '', chips: [], vars: {} })}><Eraser size={14} />清空</button>
          </div>
        )}
        {hasText && preview && channel && <SendPreview body={body()} />}
        {up.fileInput}
      </div>

      <Pop anchor={modelRef} open={pop === 'model'} onClose={() => setPop('')} width={300}>
        <div className={`mpick ${isAdmin ? '' : 'is-flat'}`}>
          {channels.map(ch => (
            <div key={ch.id} className="mpick-group">
              {isAdmin && <div className="mpick-head">{ch.name}{ch.hidden ? ' · 仅管理员' : ''}</div>}
              {ch.models.map(m => {
                const sel = composer.channelId === ch.id && composer.model === m
                const rm = ch.caps.refs?.mode === 'off' ? 0 : ch.caps.refs?.max || 0
                return (
                  <button key={m} className={`menu-item ${sel ? 'is-on' : ''}`} onClick={() => { setComposer({ channelId: ch.id, model: m }); setPop('') }}>
                    <span className="menu-label">{m}</span>
                    <span className="menu-hint">{rm ? `参考图 ≤${rm}` : '无参考图'}</span>
                    <Check size={14} className="menu-check" />
                  </button>
                )
              })}
            </div>
          ))}
          {isAdmin && <div className="mpick-foot">
            <button className="menu-item" onClick={() => { setPop(''); go('settings') }}><Settings2 size={14} /><span className="menu-label">管理渠道</span></button>
          </div>}
        </div>
      </Pop>
      <Pop anchor={paramRef} open={pop === 'params'} onClose={() => setPop('')} width={400}>
        <div className="ppick">
          <ParamControls channel={channel} params={composer.params} onChange={params => setComposer(c => {
            // 记下用户主动改过的项，换模型再换回来时恢复
            const changed = Object.fromEntries(Object.entries(params).filter(([k, v]) => (c.params as any)[k] !== v))
            return { params, wanted: { ...(c.wanted || c.params), ...changed } }
          })} />
        </div>
      </Pop>
      <Pop anchor={quotaRef} open={pop === 'quota'} onClose={() => setPop('')} width={260}>
        {quota && (
          <div className="qpop">
            <div className="qpop-big"><b>{quota.remaining}</b><span>张可用</span></div>
            <dl className="kv">
              <dt>每日额度</dt><dd>{quota.limit} 张 · 已用 {Math.min(quota.used, quota.limit)}</dd>
              {quota.bonus > 0 && <><dt>额外额度</dt><dd>{quota.bonus} 张（不过期）</dd></>}
              <dt>重置</dt><dd>{resetText(quota.resets_at) || '每天 00:00'}</dd>
            </dl>
            <p className="qpop-note">失败或取消的张数会退回额度</p>
          </div>
        )}
      </Pop>
      <PromptEditModal edit={saveEdit} setEdit={setSaveEdit} />
    </div>
  )
}

/** 实际发送的提示词：由服务端按当前渠道能力生成，和真正发送的一致 */
function SendPreview({ body }: { body: any }) {
  const key = JSON.stringify(body)
  const [state, setState] = useState<{ prompt?: string; refs?: number; edit?: boolean; calls?: number; error?: string; loading: boolean }>({ loading: true })
  useEffect(() => {
    let alive = true
    setState(s => ({ ...s, loading: true }))
    const t = setTimeout(() => {
      api<{ prompt: string; refs: number; edit: boolean; calls: number }>('/api/jobs/preview', { body })
        .then(r => alive && setState({ ...r, loading: false }))
        .catch(e => alive && setState({ error: e.message, loading: false }))
    }, 300)
    return () => { alive = false; clearTimeout(t) }
  }, [key])
  return (
    <div className="cbar-preview">
      <div className="cbar-preview-head">
        <span>实际发送</span>
        {state.loading && <Spinner size={12} />}
        {!state.error && state.prompt !== undefined && <span className="cbar-preview-meta">{[state.refs ? `附 ${state.refs} 张参考图` : '', state.calls && state.calls > 1 ? `分 ${state.calls} 次请求` : '', `${state.prompt.length} 字`].filter(Boolean).join(' · ')}</span>}
      </div>
      {state.error ? <p className="cbar-preview-err">{state.error}</p> : <p className="cbar-preview-text">{state.prompt}</p>}
    </div>
  )
}
