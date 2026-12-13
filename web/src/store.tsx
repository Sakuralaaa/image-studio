import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, type Channel, type MeInfo, type Me, type Quota, type Params, type Style, type StyleDraft, type Img, type Job } from './api'
import { fillVars } from './data/snippets'

export type Route = 'generate' | 'compare' | 'assets' | 'settings'
export const routePaths: Record<Route, string> = { generate: '/', compare: '/compare', assets: '/assets', settings: '/settings' }
function routeFromPath(p: string): Route {
  const hit = (Object.keys(routePaths) as Route[]).find(r => routePaths[r] === p)
  return hit || 'generate'
}

export interface RefImg { id: number; url: string; src?: number }
export interface Composer {
  text: string; chips: string[]; vars: Record<string, string>; refs: RefImg[]
  channelId: number | null; model: string; params: Params
  styleId: number | null; styleRef: boolean
  /** 用户自己选过的参数；切换模型时据此尽量恢复，不因中途换到不支持的模型而丢失 */
  wanted?: Params
}

const emptyComposer: Composer = { text: '', chips: [], vars: {}, refs: [], channelId: null, model: '', params: { n: 1 }, styleId: null, styleRef: false }

/** 风格编辑弹窗：提取（new）或编辑已有（edit） */
export interface StyleEditor {
  mode: 'new' | 'edit'; preview?: string; loading?: boolean; error?: string
  draft?: StyleDraft; style?: Style; target?: 'generate' | 'compare'
}
export type StyleSource = { file: File } | { imageId: number; preview?: string } | { refId: number; preview?: string }

export type ThemePref = 'system' | 'light' | 'dark'
export interface ToastAction { label: string; fn: () => void }
interface Toast { id: number; text: string; kind: 'ok' | 'err' | 'info'; action?: ToastAction }
export interface ToastOpts { action?: ToastAction; ms?: number }
/** 套用提示词时输入框已有内容：让用户选替换还是追加 */
export interface ApplyAsk { title: string; preview: string; onPick: (mode: 'replace' | 'append') => void }
export interface ApplyReq {
  text: string; label: string
  /** 编辑类条目带参考图：替换时换掉原参考图，追加时接在后面 */
  refs?: () => Promise<RefImg[]>
  /** 套用后再执行（比如记录使用次数） */
  after?: () => void
}

interface Store {
  me: Me; isAdmin: boolean; quota: Quota | null; retentionHours: number; reloadMe: () => void
  route: Route; go: (r: Route) => void
  channels: Channel[]; reloadChannels: () => Promise<void>; channelsLoaded: boolean
  composer: Composer; setComposer: (p: Partial<Composer> | ((c: Composer) => Partial<Composer>)) => void
  addChip: (t: string) => void
  finalPrompt: string
  toast: (text: string, kind?: Toast['kind'], opts?: ToastOpts) => void
  dismissToast: (id: number) => void
  toasts: Toast[]
  /** 整体改写输入框，并给出「撤销」 */
  replaceComposer: (patch: Partial<Composer>, msg: string, kind?: Toast['kind']) => void
  applyPrompt: (req: ApplyReq) => void
  applyAsk: ApplyAsk | null; setApplyAsk: (a: ApplyAsk | null) => void
  hiddenImgs: Set<number>
  deleteImages: (imgs: Img[]) => boolean
  jobHook: Hook<(j: Job) => void>
  pushJob: (j: Job) => void
  theme: ThemePref; setTheme: (t: ThemePref) => void
  galleryTick: number; bumpGallery: () => void
  market: MarketOpen | null; openMarket: (m?: MarketOpen) => void; closeMarket: () => void
  genView: 'hero' | 'gallery'; setGenView: (v: 'hero' | 'gallery') => void
  styles: Style[]; stylesLoaded: boolean; reloadStyles: () => Promise<void>
  styleEditor: StyleEditor | null; setStyleEditor: (e: StyleEditor | null) => void
  extractStyle: (src: StyleSource, target?: 'generate' | 'compare') => void
  applyStyle: Hook<(id: number | null) => void>
}
type Hook<T> = { current: T | null }
export interface MarketOpen { tab?: 'market' | 'favs' | 'mine' | 'snip' | 'style'; target?: 'generate' | 'compare' }

const Ctx = createContext<Store>(null as any)
export const useStore = () => useContext(Ctx)

function loadComposer(): Composer {
  try {
    const raw = localStorage.getItem('studio.composer')
    if (raw) return { ...emptyComposer, ...JSON.parse(raw) }
  } catch {}
  return emptyComposer
}

export function applyTheme(t: ThemePref) {
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  const meta = document.querySelectorAll('meta[name="theme-color"]')
  meta.forEach(m => m.setAttribute('content', dark ? '#0E0F0F' : '#F4F5F1'))
}

export function StoreProvider({ children, info }: { children: ReactNode; info: MeInfo }) {
  const [meInfo, setMeInfo] = useState<MeInfo>(info)
  const reloadMe = useCallback(() => { api<MeInfo>('/api/me').then(x => { if (x.authed) setMeInfo(x) }).catch(() => {}) }, [])
  const [route, setRoute] = useState<Route>(() => routeFromPath(location.pathname))
  const [channels, setChannels] = useState<Channel[]>([])
  const [channelsLoaded, setLoaded] = useState(false)
  const [composer, setComposerState] = useState<Composer>(loadComposer)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [theme, setThemeState] = useState<ThemePref>(() => (localStorage.getItem('studio.theme') as ThemePref) || 'system')
  const [galleryTick, setTick] = useState(0)
  const [market, setMarket] = useState<MarketOpen | null>(null)
  const [genView, setGenViewState] = useState<'hero' | 'gallery'>(() => (sessionStorage.getItem('studio.genview') as any) || 'hero')
  const setGenView = useCallback((v: 'hero' | 'gallery') => { sessionStorage.setItem('studio.genview', v); setGenViewState(v) }, [])
  const openMarket = useCallback((m: MarketOpen = {}) => setMarket(m), [])
  const closeMarket = useCallback(() => setMarket(null), [])
  const tid = useRef(1)
  const [styles, setStyles] = useState<Style[]>([])
  const [stylesLoaded, setStylesLoaded] = useState(false)
  const [styleEditor, setStyleEditor] = useState<StyleEditor | null>(null)
  const applyStyle = useRef<((id: number | null) => void) | null>(null)
  const jobHook = useRef<((j: Job) => void) | null>(null)
  const [applyAsk, setApplyAsk] = useState<ApplyAsk | null>(null)
  const [hiddenImgs, setHidden] = useState<Set<number>>(() => new Set())
  const pendingDel = useRef<Map<number, number[]>>(new Map())
  const reloadStyles = useCallback(async () => {
    const l = await api<Style[]>('/api/styles')
    setStyles(l); setStylesLoaded(true)
  }, [])
  useEffect(() => { reloadStyles().catch(() => setStylesLoaded(true)) }, [reloadStyles])
  const extractStyle = useCallback((src: StyleSource, target?: 'generate' | 'compare') => {
    const preview = 'file' in src ? URL.createObjectURL(src.file) : src.preview
    setStyleEditor({ mode: 'new', loading: true, preview, target })
    let req: Promise<StyleDraft>
    if ('file' in src) {
      const fd = new FormData(); fd.append('file', src.file)
      req = api<StyleDraft>('/api/styles/extract', { raw: fd })
    } else req = api<StyleDraft>('/api/styles/extract', { body: 'imageId' in src ? { image_id: src.imageId } : { ref_id: src.refId } })
    req.then(draft => setStyleEditor(e => (e && e.loading && e.preview === preview ? { ...e, loading: false, draft } : e)))
      .catch(err => setStyleEditor(e => (e && e.preview === preview ? { ...e, loading: false, error: err.message } : e)))
  }, [])

  useEffect(() => {
    const onPop = () => setRoute(routeFromPath(location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const go = useCallback((r: Route) => {
    if (location.pathname !== routePaths[r]) history.pushState(null, '', routePaths[r])
    setRoute(r)
    window.scrollTo({ top: 0 })
  }, [])

  const reloadChannels = useCallback(async () => {
    const cs = await api<Channel[]>('/api/channels')
    setChannels(cs)
    setLoaded(true)
  }, [])

  useEffect(() => { reloadChannels().catch(() => setLoaded(true)) }, [reloadChannels])

  useEffect(() => {
    const t = setTimeout(() => localStorage.setItem('studio.composer', JSON.stringify(composer)), 250)
    return () => clearTimeout(t)
  }, [composer])

  // 选中的渠道被删除时回退
  useEffect(() => {
    if (!channelsLoaded) return
    const ch = channels.find(c => c.id === composer.channelId)
    if (!ch && channels.length) {
      setComposerState(c => ({ ...c, channelId: channels[0].id, model: channels[0].models[0] || '' }))
    }
  }, [channels, channelsLoaded])

  // 选中的风格被删除时清掉
  useEffect(() => {
    if (stylesLoaded && composer.styleId && !styles.some(s => s.id === composer.styleId)) setComposerState(c => ({ ...c, styleId: null }))
  }, [styles, stylesLoaded])

  const setComposer = useCallback((p: Partial<Composer> | ((c: Composer) => Partial<Composer>)) => {
    setComposerState(c => ({ ...c, ...(typeof p === 'function' ? p(c) : p) }))
  }, [])

  const dismissToast = useCallback((id: number) => setToasts(ts => ts.filter(t => t.id !== id)), [])
  const toast = useCallback((text: string, kind: Toast['kind'] = 'ok', opts: ToastOpts = {}) => {
    const id = tid.current++
    const action = opts.action ? { label: opts.action.label, fn: () => { opts.action!.fn(); setToasts(ts => ts.filter(t => t.id !== id)) } } : undefined
    // 同一时间只保留最新的一个「撤销」，避免点错
    setToasts(ts => [...ts.filter(t => !(action && t.action)).slice(-3), { id, text, kind, action }])
    setTimeout(() => setToasts(ts => ts.filter(t => t.id !== id)), opts.ms || (action ? 6000 : kind === 'err' ? 4200 : 2400))
  }, [])

  const composerRef = useRef(composer)
  composerRef.current = composer
  const replaceComposer = useCallback((patch: Partial<Composer>, msg: string, kind: Toast['kind'] = 'ok') => {
    const prev = composerRef.current
    setComposerState(c => ({ ...c, ...patch }))
    toast(msg, kind, { action: { label: '撤销', fn: () => setComposerState(prev) } })
  }, [toast])

  const applyPrompt = useCallback((req: ApplyReq) => {
    const c0 = composerRef.current
    const run = (mode: 'replace' | 'append') => {
      const prev = composerRef.current
      const old = prev.text.trimEnd()
      const patch: Partial<Composer> = mode === 'replace'
        ? { text: req.text, chips: [], vars: {}, ...(req.refs ? { refs: [] } : {}) }
        : { text: old ? old + '\n' + req.text : req.text }
      setComposerState(c => ({ ...c, ...patch }))
      setMarket(null)
      go('generate')
      req.after?.()
      const undo = { label: '撤销', fn: () => setComposerState(prev) }
      if (!req.refs) { toast(mode === 'replace' ? `已套用${req.label}` : `已追加${req.label}`, 'ok', { action: undo }); return }
      toast('正在载入参考图', 'info')
      req.refs().then(refs => {
        setComposerState(c => ({ ...c, refs: [...c.refs, ...refs] }))
        toast(refs.length ? `已套用，载入 ${refs.length} 张参考图` : '已套用，参考图载入失败', refs.length ? 'ok' : 'err', { action: undo })
      })
    }
    const has = !!(c0.text.trim() || c0.chips.length || c0.refs.length)
    if (!has) { run('replace'); return }
    setApplyAsk({ title: req.label, preview: req.text, onPick: m => { setApplyAsk(null); run(m) } })
  }, [toast])

  // 删除图片：先从界面隐藏，6 秒内可撤销，之后才真正删除；关闭页面时立即提交
  const flushDel = useCallback((key: number, keepalive = false) => {
    const ids = pendingDel.current.get(key)
    if (!ids) return
    pendingDel.current.delete(key)
    fetch('/api/images/delete', { method: 'POST', credentials: 'same-origin', keepalive, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
      .then(() => setTick(x => x + 1)).catch(() => {})
  }, [])
  useEffect(() => {
    const f = () => pendingDel.current.forEach((_, k) => flushDel(k, true))
    window.addEventListener('pagehide', f)
    return () => window.removeEventListener('pagehide', f)
  }, [flushDel])
  const deleteImages = useCallback((imgs: Img[]) => {
    if (!imgs.length) return false
    const kept = imgs.filter(i => i.favorite).length
    if (imgs.length > 1 && !confirm(`删除所选 ${imgs.length} 张图片？${kept ? `其中 ${kept} 张已保留。` : ''}`)) return false
    if (imgs.length === 1 && kept && !confirm('这张图已保留，确定删除吗？')) return false
    const ids = imgs.map(i => i.id)
    setHidden(h => { const n = new Set(h); ids.forEach(id => n.add(id)); return n })
    const key = window.setTimeout(() => flushDel(key), 6000)
    pendingDel.current.set(key, ids)
    toast(imgs.length > 1 ? `已删除 ${imgs.length} 张` : '已删除', 'ok', {
      action: { label: '撤销', fn: () => {
        window.clearTimeout(key); pendingDel.current.delete(key)
        setHidden(h => { const n = new Set(h); ids.forEach(id => n.delete(id)); return n })
      } },
    })
    return true
  }, [toast, flushDel])

  const pushJob = useCallback((j: Job) => {
    sessionStorage.setItem('studio.job', String(j.id))
    if (jobHook.current) jobHook.current(j)
    go('generate')
  }, [])

  const addChip = useCallback((t: string) => {
    setComposerState(c => (c.chips.includes(t) ? c : { ...c, chips: [...c.chips, t] }))
  }, [])

  const setTheme = useCallback((t: ThemePref) => {
    localStorage.setItem('studio.theme', t)
    setThemeState(t)
    applyTheme(t)
  }, [])

  useEffect(() => {
    if (theme !== 'system') return
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const f = () => applyTheme('system')
    mq.addEventListener('change', f)
    return () => mq.removeEventListener('change', f)
  }, [theme])

  const finalPrompt = useMemo(() => buildPrompt(composer), [composer])
  const bumpGallery = useCallback(() => setTick(x => x + 1), [])

  const me = meInfo.user!
  const value: Store = { me, isAdmin: me.role === 'admin', quota: meInfo.quota || null, retentionHours: meInfo.retention_hours || 0, reloadMe, route, go, channels, reloadChannels, channelsLoaded, composer, setComposer, addChip, finalPrompt, toast, dismissToast, toasts, replaceComposer, applyPrompt, applyAsk, setApplyAsk, hiddenImgs, deleteImages, jobHook, pushJob, theme, setTheme, galleryTick, bumpGallery, market, openMarket, closeMarket, genView, setGenView, styles, stylesLoaded, reloadStyles, styleEditor, setStyleEditor, extractStyle, applyStyle }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function buildPrompt(c: Pick<Composer, 'text' | 'chips' | 'vars'>) {
  const base = fillVars(c.text.trim(), c.vars)
  if (!c.chips.length) return base
  const tail = c.chips.join('，')
  if (!base) return tail
  return base.replace(/[，,。.\s]+$/, '') + '，' + tail
}
