import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, RotateCw, Plus, Plug, Trash2, ArrowRight, ImagePlus, ChevronDown, PenLine, Shuffle, CheckSquare, X, Ban, Columns3 } from 'lucide-react'
import { api, marketImg, type Img, type Job, type MarketPrompt, type Params } from '../api'
import { useStore } from '../store'
import { Empty, Select, Spinner, useInterval, useNow } from '../components/ui'
import { normalizeParams } from '../components/params'
import { recipePatch, patchMessage } from '../components/recipe'
import { openCompareWith } from '../components/gallery'
import { ImageTile, Lightbox, useImageActions } from '../components/gallery'
import { useSentinel } from '../components/useImages'
import { Composer } from '../components/composer'
import { useApplyMarket } from '../components/market'
import { PixelField } from '../components/pixel'
import { aspectNumber, describeParams, fmtDuration } from '../labels'

const PAGE = 30
const isActive = (j: Job) => j.status === 'queued' || j.status === 'running'

export default function Generate() {
  const { channels, channelsLoaded, go, bumpGallery, isAdmin, reloadMe, toast, hiddenImgs, jobHook } = useStore()
  const [rawJobs, setJobs] = useState<Job[]>([])
  // 撤销期内删除的图片先隐藏；整组都删掉的完成任务也隐藏
  const jobs = useMemo(() => rawJobs.flatMap(j => {
    if (!j.images.some(i => hiddenImgs.has(i.id))) return [j]
    const images = j.images.filter(i => !hiddenImgs.has(i.id))
    return images.length || j.status !== 'done' ? [{ ...j, images }] : []
  }), [rawJobs, hiddenImgs])
  const [more, setMore] = useState(true)
  const [sel, setSelState] = useState<number>(() => Number(sessionStorage.getItem('studio.job') || 0))
  const setSel = (id: number) => { sessionStorage.setItem('studio.job', String(id)); setSelState(id) }
  const prevActive = useRef<Set<number>>(new Set())
  const busy = useRef(false)

  // 刷新最新一页，合并到已加载的列表里
  const refresh = async () => {
    const res = await api<{ jobs: Job[] }>(`/api/jobs?limit=${PAGE}`)
    setJobs(old => {
      const fresh = new Map(res.jobs.map(j => [j.id, j]))
      const minId = res.jobs.length ? res.jobs[res.jobs.length - 1].id : 0
      const tail = old.filter(j => j.id < minId && !fresh.has(j.id))
      return [...res.jobs, ...tail]
    })
    if (res.jobs.length < PAGE) setMore(false)
    const active = new Set(res.jobs.filter(isActive).map(j => j.id))
    let finished = false
    prevActive.current.forEach(id => { if (!active.has(id)) finished = true })
    prevActive.current = active
    if (finished) { bumpGallery(); reloadMe() }
  }
  const loadMore = async () => {
    if (busy.current || !more || !jobs.length) return
    busy.current = true
    try {
      const res = await api<{ jobs: Job[] }>(`/api/jobs?limit=${PAGE}&before=${jobs[jobs.length - 1].id}`)
      setJobs(l => [...l, ...res.jobs.filter(j => !l.some(x => x.id === j.id))])
      if (res.jobs.length < PAGE) setMore(false)
    } finally { busy.current = false }
  }
  useEffect(() => { refresh().catch(() => {}) }, [])
  const anyActive = jobs.some(isActive)
  useInterval(() => { refresh().catch(() => {}) }, anyActive ? 1500 : null)
  const sentinel = useSentinel(loadMore, more && jobs.length > 0)

  const onJob = (job: Job) => {
    setJobs(js => [job, ...js.filter(x => x.id !== job.id)])
    prevActive.current.add(job.id)
    setSel(job.id)
  }
  useEffect(() => { jobHook.current = onJob; return () => { jobHook.current = null } })
  // 重试 / 同配方再抽：新建任务，原任务（包括失败的）保留在左侧列表里
  const retry = async (j: Job, over?: RetryOver) => {
    try {
      const job = await api<Job>(`/api/jobs/${j.id}/retry`, { body: over || {} })
      onJob(job)
      reloadMe()
    } catch (e: any) { toast(e.message, 'err'); reloadMe() }
  }
  const cancel = async (j: Job) => {
    try {
      const nj = await api<Job>(`/api/jobs/${j.id}/cancel`, { method: 'POST' })
      setJobs(js => js.map(x => (x.id === nj.id ? nj : x)))
      reloadMe()
      toast('已取消，未生成的张数已退回额度')
    } catch (e: any) { toast(e.message, 'err'); refresh().catch(() => {}) }
  }
  const dropJob = (j: Job) => {
    api(`/api/jobs/${j.id}`, { method: 'DELETE' }).catch(() => {})
    setJobs(js => js.filter(x => x.id !== j.id))
    setSel(0)
  }
  // 结果里的图片被保留后同步到任务列表（删除走全局的隐藏 + 撤销）
  const patchImg = (img: Img) => setJobs(js => js.map(j => (j.id === img.job_id ? { ...j, images: j.images.map(x => (x.id === img.id ? img : x)) } : j)))

  const current = jobs.find(j => j.id === sel)
  const known = rawJobs.some(j => j.id === sel)
  useEffect(() => { if (sel && rawJobs.length && !known && !more) setSel(0) }, [sel, rawJobs.length, known, more])

  if (channelsLoaded && channels.length === 0) {
    return (
      <div className="gen-empty">
        {isAdmin
          ? <Empty art="plug" title="先接入一个渠道" action={<button className="btn btn-primary" onClick={() => go('settings')}><Plug size={16} />添加渠道</button>} />
          : <Empty art="plug" title="暂无可用模型" text="请联系管理员开通" />}
      </div>
    )
  }

  return (
    <div className={`gen gen-split ${jobs.length ? 'has-rail' : ''}`}>
      {jobs.length > 0 && (
        <aside className="rail" aria-label="最近生成">
          <button className={`rail-new ${!current ? 'is-on' : ''}`} onClick={() => setSel(0)} title="新的创作" aria-label="新的创作"><Plus size={20} /></button>
          {jobs.map(j => <RailItem key={j.id} job={j} on={j.id === sel} onClick={() => setSel(j.id)} />)}
          <div ref={sentinel} className="rail-end">{more && <Spinner size={16} />}</div>
          <button className="rail-all" onClick={() => go('assets')} title="打开图库" aria-label="打开图库"><ArrowRight size={16} /></button>
        </aside>
      )}
      <div className="gen-main">
        {current ? <JobView key={current.id} job={current} onRetry={over => retry(current, over)} onCancel={() => cancel(current)} onDrop={() => dropJob(current)} onPatch={patchImg} /> : <Hero />}
      </div>
      <Composer onJob={onJob} />
    </div>
  )
}

function RailItem({ job, on, onClick }: { job: Job; on: boolean; onClick: () => void }) {
  const first = job.images[0]
  const failed = job.status === 'failed'
  const canceled = job.status === 'canceled'
  return (
    <button className={`rail-item ${on ? 'is-on' : ''} ${failed ? 'is-fail' : ''}`} onClick={onClick} title={job.prompt} aria-label={job.prompt}>
      {first ? <img src={first.thumb} alt="" loading="lazy" draggable={false} />
        : failed ? <AlertTriangle size={18} />
        : canceled ? <Ban size={18} />
        : <PixelField size="sm" />}
      {isActive(job) && first && <span className="rail-spin"><Spinner size={14} /></span>}
      {job.images.length > 1 && <span className="rail-count">{job.images.length}</span>}
    </button>
  )
}

function JobView({ job, onRetry, onCancel, onDrop, onPatch }: {
  job: Job; onRetry: (over?: RetryOver) => Promise<void>; onCancel: () => void; onDrop: () => void; onPatch: (img: Img) => void
}) {
  const { deleteImages } = useStore()
  const [lb, setLb] = useState<number | null>(null)
  const actions = useImageActions(onPatch)
  // 打开时仍在生成的任务，之后到达的图片播放揭示动画
  const seen = useRef<Set<number> | null>(null)
  if (seen.current === null) seen.current = isActive(job) ? new Set(job.images.map(i => i.id)) : null
  const [revealed, setRevealed] = useState<number[]>([])
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<number[]>([])
  const togglePick = (id: number) => setPicked(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id]))
  const pickedImgs = job.images.filter(i => picked.includes(i.id))
  const endPick = () => { setPicking(false); setPicked([]) }
  const usePicked = async () => { await actions.asRef(pickedImgs); endPick() }
  const delPicked = () => { if (deleteImages(pickedImgs)) endPick() }
  const fresh = (id: number) => !!seen.current && !seen.current.has(id) && !revealed.includes(id)
  const active = isActive(job)
  const ended = job.status === 'failed' || job.status === 'canceled'
  const n = Math.max(1, Math.min(job.params?.n || 1, 8))
  const slots = active ? Math.max(0, n - job.images.length) : 0
  const count = job.images.length + slots
  const ar = aspectNumber(job.params?.aspect, job.params?.size)
  // 揭示过程中保持等待面的比例，避免中途跳动；没有预估比例时用图片本身的
  const slotRatio = (img?: Img) => ar || (img && img.width && img.height ? img.width / img.height : 0)
  useEffect(() => { if (lb !== null && lb >= job.images.length) setLb(job.images.length ? job.images.length - 1 : null) }, [job.images.length])

  return (
    <section className="jv">
      <JobBar job={job} picking={picking} picked={picked.length} onPick={() => setPicking(true)} onUsePicked={usePicked} onDelPicked={delPicked} onEndPick={endPick} onCancel={onCancel} onAgain={() => onRetry()} />
      {ended ? (
        <JobFailed job={job} onRetry={onRetry} onDrop={onDrop} />
      ) : (
        <div className={`jv-grid c${Math.min(count, 4)}`}>
          {Array.from({ length: count }, (_, i) => {
            const img = job.images[i]
            // 已经在看的图直接显示；等待中的和刚到的图共用同一块等待面，原地揭示
            if (img && !fresh(img.id)) return (
              <div key={'i' + img.id} className="jv-cell" style={{ aspectRatio: `${img.width || 1} / ${img.height || 1}` }}>
                <ImageTile img={img} actions={actions} onOpen={() => setLb(i)} selected={picked.includes(img.id)} onSelect={picking ? () => togglePick(img.id) : undefined} onLongPress={() => { setPicking(true); setPicked([img.id]) }} />
              </div>
            )
            return (
              <div key={'p' + i} className="jv-cell" style={{ aspectRatio: String(slotRatio(img) || 1) }}>
                <Pending job={job} src={img?.url} onDone={img ? () => setRevealed(r => [...r, img.id]) : undefined} />
              </div>
            )
          })}
        </div>
      )}
      {lb !== null && job.images[lb] && <Lightbox list={job.images} index={lb} onIndex={setLb} onClose={() => setLb(null)} actions={actions} onChange={onPatch} />}
    </section>
  )
}

/** 结果上方的提示词行：可展开，「在此基础上改」把整套配方填回输入框 */
function JobBar({ job, picking, picked, onPick, onUsePicked, onDelPicked, onEndPick, onCancel, onAgain }: {
  job: Job; picking: boolean; picked: number; onPick: () => void; onUsePicked: () => void; onDelPicked: () => void; onEndPick: () => void; onCancel: () => void; onAgain: () => void
}) {
  const { channels, styles, replaceComposer, go } = useStore()
  const [open, setOpen] = useState(false)
  const [canceling, setCanceling] = useState(false)
  const active = isActive(job)
  const meta = [
    job.model,
    job.style_name && `风格 ${job.style_name}${job.style_ref ? '（附源图）' : ''}`,
    (job.refs?.length || 0) > 0 && `参考图 ${job.refs.length}`,
    ...describeParams(job.params || {}).filter(p => p.k !== '张数' || (job.params?.n || 1) > 1).map(p => p.v),
  ].filter(Boolean).join(' · ')
  const edit = () => {
    const { patch, miss } = recipePatch(job, channels, styles)
    replaceComposer(patch, patchMessage('配方已填入输入框，可以接着改', miss), miss.length ? 'info' : 'ok')
  }
  const compare = () => { openCompareWith(job, channels); go('compare') }
  return (
    <div className={`jv-bar ${open ? 'is-open' : ''}`}>
      <button className="jv-ptext" onClick={() => setOpen(o => !o)} aria-expanded={open} title={open ? '收起' : '展开完整提示词'}>
        <span className="jv-prompt">{job.prompt}</span>
        <ChevronDown size={16} className="jv-caret" />
      </button>
      <div className="jv-bar-row">
        <span className="jv-meta">{meta}</span>
        <span className="jv-actions">
          {active ? (
            <>
              <span className="jv-note">{job.status === 'queued' ? '排队中' : '生成中'}，离开页面也会在后台继续</span>
              <button className="btn btn-sm btn-secondary" disabled={canceling} onClick={() => { setCanceling(true); onCancel() }}>{canceling ? <Spinner size={14} /> : <X size={15} />}取消</button>
            </>
          ) : picking ? (
            <>
              <span className="jv-note">{picked ? `已选 ${picked} 张` : '点选图片，可多选'}</span>
              <button className="btn btn-sm btn-primary" disabled={!picked} onClick={onUsePicked}><ImagePlus size={15} />作为参考图</button>
              <button className="btn btn-sm btn-secondary is-danger" disabled={!picked} onClick={onDelPicked}><Trash2 size={15} />删除</button>
              <button className="btn btn-sm btn-ghost" onClick={onEndPick}>完成</button>
            </>
          ) : (
            <>
              {job.images.length > 0 && <button className="btn btn-sm btn-ghost" onClick={onPick}><CheckSquare size={15} />选择</button>}
              {job.status === 'done' && <button className="btn btn-sm btn-ghost hide-xs" onClick={compare}><Columns3 size={15} />拿去对比</button>}
              {job.status === 'done' && <button className="btn btn-sm btn-ghost" onClick={onAgain}><Shuffle size={15} />再抽</button>}
              <button className="btn btn-sm btn-secondary" onClick={edit}><PenLine size={15} />在此基础上改</button>
            </>
          )}
        </span>
      </div>
    </div>
  )
}

/** 失败 / 已取消：说明原因，可换模型重试 */
function JobFailed({ job, onRetry, onDrop }: { job: Job; onRetry: (over?: RetryOver) => Promise<void>; onDrop: () => void }) {
  const { channels, isAdmin } = useStore()
  const canceled = job.status === 'canceled'
  const opts = channels.flatMap(c => c.models.map(m => ({ value: `${c.id}|${m}`, label: m, hint: isAdmin ? c.name : undefined })))
  const origin = `${job.channel_id}|${job.model}`
  const [pick, setPick] = useState(opts.some(o => o.value === origin) ? origin : opts[0]?.value || '')
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    const [cid, ...rest] = pick.split('|')
    const ch = channels.find(c => c.id === Number(cid))
    const changed = pick !== origin
    try {
      await onRetry(changed && ch ? { channel_id: ch.id, model: rest.join('|'), params: normalizeParams(ch, job.params || {}) } : undefined)
    } finally { setBusy(false) }
  }
  const refs = job.ref_items || []
  return (
    <div className="jv-fail">
      <div className={`jv-fail-icon ${canceled ? 'is-muted' : ''}`}>{canceled ? <Ban size={22} /> : <AlertTriangle size={22} />}</div>
      <p className="jv-fail-title">{canceled ? '已取消' : '生成失败'}</p>
      {!canceled && <p className="jv-fail-text">{job.error || '没有返回图片'}</p>}
      {refs.length > 0 && <div className="jv-fail-refs">{refs.map(r => <img key={r.id} src={r.url} alt="" />)}</div>}
      <div className="jv-fail-retry">
        <span className="jv-fail-label">用这个模型重试</span>
        <Select value={pick} options={opts} onChange={setPick} placeholder="选择模型" />
      </div>
      <div className="jv-fail-actions">
        <button className="btn btn-primary" onClick={retry} disabled={busy || !pick}>{busy ? <Spinner /> : <RotateCw size={16} />}{pick !== origin ? '换模型重试' : '重试'}</button>
        <button className="btn btn-secondary" onClick={onDrop}><Trash2 size={16} />移除</button>
      </div>
    </div>
  )
}

type RetryOver = { channel_id: number; model: string; params: Params }

function Pending({ job, src, onDone }: { job: Job; src?: string; onDone?: () => void }) {
  return (
    <div className="tile tile-skel tile-pixel">
      <PixelField src={src} onDone={onDone} />
      {!src && <Elapsed job={job} />}
    </div>
  )
}

function Elapsed({ job }: { job: Job }) {
  const now = useNow(true)
  const elapsed = job.started_at ? now - job.started_at : 0
  return <span className="skel-time">{job.status === 'queued' ? '排队中' : fmtDuration(elapsed)}</span>
}

let heroCache: MarketPrompt[] | null = null

function Hero() {
  const [items, setItems] = useState<MarketPrompt[]>(heroCache || [])
  const apply = useApplyMarket()
  useEffect(() => { if (!heroCache) api<MarketPrompt[]>('/api/market/hero').then(x => { heroCache = x; setItems(x) }).catch(() => {}) }, [])
  return (
    <section className="hero">
      <h1 className="hero-title">脑海里的画面，<br className="br-sm" />一句话就到眼前。</h1>
      <div className="fan">
        {(items.length ? items : Array.from({ length: 5 }, () => null)).map((p, i) => (
          <button key={p ? p.id : i} className={`fan-card f${i}`} onClick={() => p && apply(p)} disabled={!p} aria-label={p ? `套用：${p.title}` : '示例'}>
            {p && <img src={marketImg(p.preview)} alt="" draggable={false} />}
            {p && <span className="fan-tip">{p.title}</span>}
          </button>
        ))}
      </div>
      <p className="hero-hint">点一张卡片套用它的提示词，再改成你想要的样子</p>
    </section>
  )
}
