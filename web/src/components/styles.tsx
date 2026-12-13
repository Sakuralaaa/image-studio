import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, Download, ImagePlus, Palette, Pencil, Pin, Plus, Search, Settings2, Trash2, Upload, X, AlertTriangle, Library } from 'lucide-react'
import { api, paletteRoles, type PaletteColor, type Style } from '../api'
import { useStore } from '../store'
import { Empty, Modal, Pop, Select, Spinner } from './ui'

const IMG_ACCEPT = 'image/*,.heic,.heif,.avif,.bmp,.tif,.tiff'
const normHex = (h: string) => {
  let x = h.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(x)) x = x.split('').map(c => c + c).join('')
  return /^[0-9a-f]{6}$/i.test(x) ? '#' + x.toUpperCase() : ''
}

/** 与服务端 styleBlock 一致，仅用于预览 */
export function styleBlockText(s: Pick<Style, 'style_prompt' | 'palette'>) {
  let sp = s.style_prompt.trim()
  if (sp && !/[。.]$/.test(sp)) sp += '。'
  const parts = s.palette.filter(c => normHex(c.hex)).map(c => {
    const label = [c.role.trim(), c.name.trim()].filter(Boolean).join('·')
    return (label ? label + ' ' : '') + normHex(c.hex)
  })
  const line = parts.length ? '色卡：' + parts.join('、') : ''
  if (sp && line) return sp + '\n' + line + '。'
  return line ? line + '。' : sp
}

/** 色条：按面积占比（没有时等分） */
export function Swatches({ palette, className = '' }: { palette: PaletteColor[]; className?: string }) {
  return (
    <span className={`swatches ${className}`}>
      {palette.map((c, i) => <i key={i} style={{ background: c.hex, flexGrow: c.share ? Math.max(c.share * 100, 4) : 1 }} title={`${c.role ? c.role + ' ' : ''}${c.name ? c.name + ' ' : ''}${c.hex}`} />)}
    </span>
  )
}

export function Dots({ palette, n = 4 }: { palette: PaletteColor[]; n?: number }) {
  return <span className="sdots">{palette.slice(0, n).map((c, i) => <i key={i} style={{ background: c.hex }} />)}</span>
}

/** 选图提取：返回一个隐藏的文件输入与打开方法 */
export function useStylePicker(target?: 'generate' | 'compare') {
  const { extractStyle } = useStore()
  const ref = useRef<HTMLInputElement>(null)
  const input = <input ref={ref} type="file" accept={IMG_ACCEPT} hidden onChange={e => { const f = e.target.files?.[0]; if (f) extractStyle({ file: f }, target); e.target.value = '' }} />
  return { pick: () => ref.current?.click(), input }
}

// ---------------- 审阅 / 编辑弹窗 ----------------
interface Form { name: string; category: string; subcategory: string; style_prompt: string; palette: PaletteColor[] }

export function StyleEditorHost() {
  const { styleEditor: ed, setStyleEditor, toast, reloadStyles, setComposer, go, applyStyle, isAdmin } = useStore()
  const [f, setF] = useState<Form | null>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!ed) { setF(null); return }
    const src = ed.mode === 'edit' ? ed.style : ed.draft
    if (src) setF({ name: src.name, category: src.category, subcategory: src.subcategory, style_prompt: src.style_prompt, palette: src.palette.map(c => ({ ...c })) })
  }, [ed?.draft, ed?.style])
  // 审阅期间给源图续期，避免长时间打开弹窗后源图被清理
  const refId = ed?.draft?.ref_id
  useEffect(() => {
    if (!refId) return
    const t = setInterval(() => { api('/api/refs/touch', { body: { ids: [refId] } }).catch(() => {}) }, 10 * 60e3)
    return () => clearInterval(t)
  }, [refId])
  if (!ed) return null
  const close = () => { if (ed.preview?.startsWith('blob:')) URL.revokeObjectURL(ed.preview); setStyleEditor(null) }
  const img = ed.mode === 'edit' ? ed.style?.source || ed.style?.thumb : ed.draft?.source_url || ed.preview
  const measured = ed.draft?.measured || []

  const setRow = (i: number, patch: Partial<PaletteColor>) => setF(x => x && ({ ...x, palette: x.palette.map((c, k) => (k === i ? { ...c, ...patch } : c)) }))
  const move = (i: number, d: number) => setF(x => {
    if (!x) return x
    const p = [...x.palette]; const j = i + d
    if (j < 0 || j >= p.length) return x
    ;[p[i], p[j]] = [p[j], p[i]]
    return { ...x, palette: p }
  })
  const save = async (apply: boolean) => {
    if (!f) return
    const palette = f.palette.map(c => ({ ...c, hex: normHex(c.hex) })).filter(c => c.hex)
    setSaving(true)
    try {
      const body = { ...f, palette }
      let st: Style
      if (ed.mode === 'edit' && ed.style) st = await api<Style>(`/api/styles/${ed.style.id}`, { method: 'PUT', body })
      else {
        try { st = await api<Style>('/api/styles', { body: { ...body, ref_id: ed.draft?.ref_id } }) }
        catch (e: any) {
          // 源图已失效时不丢掉已经改好的内容：不带源图保存
          if (!/源图已失效/.test(e.message)) throw e
          st = await api<Style>('/api/styles', { body })
          toast('源图已过期，已保存色卡和描述（不含源图）', 'info')
        }
      }
      await reloadStyles()
      if (apply) {
        if (ed.target === 'compare' && applyStyle.current) applyStyle.current(st.id)
        else { setComposer({ styleId: st.id }); go('generate') }
        toast(`已套用风格「${st.name}」`)
      } else toast(ed.mode === 'edit' ? '风格已保存' : '已存入风格库')
      close()
    } catch (e: any) { toast(e.message, 'err') }
    finally { setSaving(false) }
  }

  const title = ed.mode === 'edit' ? '编辑风格' : '提取风格'
  const footer = f && !ed.loading ? (
    <>
      <button className="btn btn-secondary hide-xs" onClick={close}>取消</button>
      <button className="btn btn-secondary" onClick={() => save(false)} disabled={saving}>{ed.mode === 'edit' ? '保存' : '仅保存到风格库'}</button>
      <button className="btn btn-primary" onClick={() => save(true)} disabled={saving}>{saving && <Spinner />}保存并套用</button>
    </>
  ) : undefined

  return (
    <Modal open onClose={close} wide title={title} className="st-modal" footer={footer}>
      <div className="st-review">
        <div className="st-side">
          <div className="st-img">{img ? <img src={img} alt="" /> : <Swatches palette={f?.palette || []} className="is-fill" />}</div>
          {measured.length > 0 ? (
            <div className="st-measured">
              <Swatches palette={measured} />
              <span>实测 {measured.length} 色 · 按面积</span>
            </div>
          ) : f && f.palette.length > 0 && (
            <div className="st-measured">
              <Swatches palette={f.palette} />
              <span>色卡 {f.palette.length} 色</span>
            </div>
          )}
        </div>
        <div className="st-main">
          {ed.loading && <div className="st-loading"><Spinner size={20} /><span>正在测色并分析风格…</span></div>}
          {ed.error && <div className="st-note is-err"><AlertTriangle size={16} /><span>{ed.error}</span></div>}
          {f && !ed.loading && (
            <>
              {ed.draft && !ed.draft.configured && (
                <div className="st-note"><span>未配置风格分析模型，已按面积给出色卡；名称和描述可以自己填。</span>
                  {isAdmin && <button className="btn btn-ghost btn-sm" onClick={() => { close(); sessionStorage.setItem('studio.settab', 'system'); go('settings') }}><Settings2 size={14} />去设置</button>}
                </div>
              )}
              {ed.draft?.analysis_error && <div className="st-note is-err"><AlertTriangle size={16} /><span>{ed.draft.analysis_error}。已保留实测色卡，描述可以手动填写。</span></div>}
              <div className="st-row3">
                <label className="field"><span className="field-label">名称</span><input className="input" value={f.name} maxLength={24} placeholder="如 冷雾胶片感" onChange={e => setF({ ...f, name: e.target.value })} /></label>
                <label className="field"><span className="field-label">分类</span><input className="input" value={f.category} maxLength={16} placeholder="摄影" onChange={e => setF({ ...f, category: e.target.value })} /></label>
                <label className="field"><span className="field-label">细分</span><input className="input" value={f.subcategory} maxLength={16} placeholder="胶片" onChange={e => setF({ ...f, subcategory: e.target.value })} /></label>
              </div>
              <label className="field">
                <span className="field-row"><span className="field-label">风格描述</span><span className="grow" /><span className="st-count">{f.style_prompt.length} 字</span></span>
                <textarea className="input" rows={4} value={f.style_prompt} placeholder="画风、渲染、光影、材质、调色、景深……不写画面内容" onChange={e => setF({ ...f, style_prompt: e.target.value })} />
              </label>
              <div className="field">
                <div className="field-row"><span className="field-label">色卡</span><span className="grow" />
                  <button className="btn btn-ghost btn-sm" disabled={f.palette.length >= 12} onClick={() => setF({ ...f, palette: [...f.palette, { hex: '#888888', role: '点缀', name: '' }] })}><Plus size={14} />添加颜色</button>
                </div>
                <div className="prow-list">
                  {f.palette.map((c, i) => (
                    <div className="pc-row" key={i}>
                      <label className="pc-sw" style={{ background: normHex(c.hex) || 'transparent' }}>
                        <input type="color" value={normHex(c.hex) || '#888888'} onChange={e => setRow(i, { hex: e.target.value.toUpperCase() })} aria-label="选择颜色" />
                      </label>
                      <input className={`input pc-hex ${normHex(c.hex) ? '' : 'is-bad'}`} value={c.hex} maxLength={7} onChange={e => setRow(i, { hex: e.target.value })} onBlur={e => { const h = normHex(e.target.value); if (h) setRow(i, { hex: h }) }} aria-label="颜色值" />
                      <Select size="sm" className="pc-role" value={c.role} placeholder="角色" onChange={v => setRow(i, { role: v })} options={paletteRoles.map(r => ({ value: r, label: r }))} />
                      <input className="input pc-name" value={c.name} maxLength={12} placeholder="颜色名" onChange={e => setRow(i, { name: e.target.value })} />
                      <span className="pc-act">
                        <button className="icon-btn sm" disabled={i === 0} onClick={() => move(i, -1)} aria-label="上移"><ArrowUp size={14} /></button>
                        <button className="icon-btn sm" disabled={i === f.palette.length - 1} onClick={() => move(i, 1)} aria-label="下移"><ArrowDown size={14} /></button>
                        <button className="icon-btn sm is-danger" onClick={() => setF({ ...f, palette: f.palette.filter((_, k) => k !== i) })} aria-label="移除"><X size={14} /></button>
                      </span>
                    </div>
                  ))}
                  {f.palette.length === 0 && <span className="muted sm-text">没有颜色</span>}
                </div>
              </div>
              <div className="st-preview"><span className="field-label">套用时追加</span><p>{styleBlockText(f) || '（空）'}</p></div>
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}

// ---------------- 输入框里的风格选择 ----------------
export function StylePill({ value, styleRef, onChange, refSupported, target = 'generate' }: {
  value: number | null; styleRef: boolean; onChange: (id: number | null, ref: boolean) => void; refSupported: boolean; target?: 'generate' | 'compare'
}) {
  const { styles, openMarket } = useStore()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const btn = useRef<HTMLButtonElement>(null)
  const pk = useStylePicker(target)
  const cur = styles.find(s => s.id === value)
  const shown = styles.filter(s => !q || (s.name + s.category + s.subcategory).toLowerCase().includes(q.toLowerCase()))
  return (
    <>
      <button ref={btn} className={`pill pill-style ${cur ? 'is-active' : ''} ${open ? 'is-open' : ''}`} onClick={() => setOpen(o => !o)} title={cur ? `风格：${cur.name}` : '风格'}>
        {cur ? <Dots palette={cur.palette} n={3} /> : <Palette size={14} />}
        <span className="pill-text hide-xs">{cur ? cur.name : '风格'}</span>
      </button>
      {cur && <button className="pill-x hide-xs" onClick={() => onChange(null, styleRef)} aria-label="不使用风格" title="不使用风格"><X size={12} /></button>}
      <Pop anchor={btn} open={open} onClose={() => setOpen(false)} width={320}>
        <div className="spick">
          {styles.length > 6 && <div className="search sm spick-search"><Search size={14} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="搜索风格" autoFocus /></div>}
          {styles.length === 0 && <div className="spick-empty">还没有风格。从一张喜欢的图里提取色调和画风，之后一键套用。</div>}
          {cur && <button className="menu-item spick-none" onClick={() => { onChange(null, styleRef); setOpen(false) }}><X size={14} /><span className="menu-label">不使用风格</span></button>}
          <div className="spick-list">
            {shown.map(s => (
              <button key={s.id} className={`menu-item spick-item ${s.id === value ? 'is-on' : ''}`} onClick={() => { onChange(s.id === value ? null : s.id, styleRef); setOpen(false) }}>
                {s.thumb ? <img src={s.thumb} alt="" /> : <Swatches palette={s.palette} className="spick-noimg" />}
                <span className="spick-text"><span className="menu-label">{s.name}</span><Swatches palette={s.palette} /></span>
                <Check size={14} className="menu-check" />
              </button>
            ))}
          </div>
          {styles.length > 0 && (
            <>
              <label className={`spick-ref ${refSupported && cur?.source ? '' : 'is-disabled'}`}>
                <input type="checkbox" checked={styleRef && refSupported} disabled={!refSupported || !cur?.source} onChange={e => onChange(value, e.target.checked)} />
                <span className="cbox">{styleRef && refSupported && <Check size={11} strokeWidth={3} />}</span>
                <span>同时附源图作参考</span>
              </label>
              {(!refSupported || !cur || !cur.source) && <div className="spick-ref-note">{!refSupported ? '当前模型不支持参考图，换个模型才能附源图' : !cur ? '先选一个风格' : '这个风格没有源图'}</div>}
            </>
          )}
          <div className="mpick-foot">
            <button className="menu-item" onClick={() => { setOpen(false); pk.pick() }}><ImagePlus size={14} /><span className="menu-label">从图片提取风格</span></button>
            <button className="menu-item" onClick={() => { setOpen(false); openMarket({ tab: 'style', target }) }}><Library size={14} /><span className="menu-label">管理风格库</span></button>
          </div>
        </div>
      </Pop>
      {pk.input}
    </>
  )
}

// ---------------- 风格库（提示词弹窗里的一个标签） ----------------
export function StyleTab() {
  const { styles, stylesLoaded, reloadStyles, toast, setStyleEditor, setComposer, closeMarket, go, market, applyStyle, composer } = useStore()
  const [q, setQ] = useState('')
  const [cat, setCat] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const pk = useStylePicker(market?.target === 'compare' ? 'compare' : 'generate')
  useEffect(() => { reloadStyles().catch(() => {}) }, [])
  const cats = useMemo(() => Array.from(new Set(styles.map(s => s.category).filter(Boolean))), [styles])
  const kw = q.trim().toLowerCase()
  const shown = styles.filter(s => (!cat || s.category === cat) && (!kw || [s.name, s.category, s.subcategory, s.style_prompt, ...s.palette.map(c => c.name + c.hex)].join(' ').toLowerCase().includes(kw)))

  const use = (s: Style) => {
    if (market?.target === 'compare' && applyStyle.current) applyStyle.current(s.id)
    else { setComposer({ styleId: s.id }); go('generate') }
    closeMarket()
    toast(`已套用风格「${s.name}」`)
  }
  const pin = async (s: Style) => { await api(`/api/styles/${s.id}`, { method: 'PATCH', body: { pinned: !s.pinned } }); reloadStyles() }
  const del = async (s: Style) => {
    if (!confirm(`删除风格「${s.name}」？用它生成过的图片不受影响。`)) return
    await api(`/api/styles/${s.id}`, { method: 'DELETE' })
    if (composer.styleId === s.id) setComposer({ styleId: null })
    reloadStyles(); toast('已删除')
  }
  const doImport = async (f: File) => {
    try {
      const data = JSON.parse(await f.text())
      const list = Array.isArray(data) ? data : data.styles
      if (!Array.isArray(list)) throw new Error()
      const res = await api<{ added: number; skipped: number }>('/api/styles/import', { body: { styles: list } })
      toast(`导入 ${res.added} 个${res.skipped ? `，跳过 ${res.skipped} 个重复` : ''}`)
      reloadStyles()
    } catch { toast('文件格式不正确', 'err') }
  }

  return (
    <>
      <div className="mk-filters mk-filters-mine">
        <div className="search mk-search"><Search size={16} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="搜索名称、描述或颜色" /></div>
        <button className="btn btn-secondary" onClick={() => file.current?.click()}><Upload size={16} /><span className="hide-xs">导入</span></button>
        <a className="btn btn-secondary" href="/api/styles/export"><Download size={16} /><span className="hide-xs">导出</span></a>
        <button className="btn btn-primary" onClick={pk.pick}><ImagePlus size={16} />提取风格</button>
        <input ref={file} type="file" accept="application/json,.json" hidden onChange={e => { const f = e.target.files?.[0]; if (f) doImport(f); e.target.value = '' }} />
        {pk.input}
      </div>
      {cats.length > 1 && (
        <div className="mk-tags">
          <button className={`chip ${!cat ? 'is-on' : ''}`} onClick={() => setCat('')}>全部</button>
          {cats.map(c => <button key={c} className={`chip ${cat === c ? 'is-on' : ''}`} onClick={() => setCat(cat === c ? '' : c)}>{c}</button>)}
        </div>
      )}
      <div className="mk-scroll">
        {stylesLoaded && styles.length === 0 && (
          <Empty art="frame" title="还没有风格" text="从一张喜欢的图里提取色调和画风，之后一键套用" action={<button className="btn btn-primary" onClick={pk.pick}><ImagePlus size={16} />提取风格</button>} />
        )}
        {styles.length > 0 && shown.length === 0 && <Empty art="frame" title="没有匹配的风格" />}
        <div className="mk-grid">
          {shown.map(s => (
            <article key={s.id} className={`scard ${s.pinned ? 'is-pinned' : ''} ${composer.styleId === s.id ? 'is-active' : ''}`}>
              <div className="scard-img" onClick={() => use(s)}>
                {s.thumb ? <img src={s.thumb} alt="" loading="lazy" /> : <Swatches palette={s.palette} className="is-fill" />}
                <Swatches palette={s.palette} className="scard-strip" />
              </div>
              <div className="scard-body">
                <div className="pcard-head">
                  <h4 className="pcard-title" title={s.name}>{s.name}</h4>
                  <button className={`icon-btn sm ${s.pinned ? 'is-star' : ''}`} onClick={() => pin(s)} title={s.pinned ? '取消置顶' : '置顶'} aria-label="置顶"><Pin size={16} /></button>
                </div>
                <div className="mcard-meta">{[s.category, s.subcategory].filter(Boolean).join(' · ') || '未分类'} · 用过 {s.use_count} 次</div>
                <p className="scard-text">{s.style_prompt || '（没有描述，只套用色卡）'}</p>
              </div>
              <div className="mcard-foot">
                <button className="icon-btn sm" onClick={() => setStyleEditor({ mode: 'edit', style: s, target: market?.target })} aria-label="编辑" title="编辑"><Pencil size={16} /></button>
                <button className="icon-btn sm is-danger" onClick={() => del(s)} aria-label="删除" title="删除"><Trash2 size={16} /></button>
                <span className="grow" />
                <button className="btn btn-primary btn-sm" onClick={() => use(s)}>{composer.styleId === s.id ? '使用中' : '套用'}</button>
              </div>
            </article>
          ))}
        </div>
      </div>
    </>
  )
}
