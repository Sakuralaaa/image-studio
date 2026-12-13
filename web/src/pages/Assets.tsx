import { useEffect, useState } from 'react'
import { Search, CheckSquare, PackageOpen, X, FolderOpen, ImagePlus, Trash2, Clock } from 'lucide-react'
import { api, downloadPost, type Facet, type Img, type UserRow } from '../api'
import { useStore } from '../store'
import { Empty, Segmented, Select, Spinner } from '../components/ui'
import { ImageTile, Justified, Lightbox, useImageActions } from '../components/gallery'
import { useImages, useSentinel } from '../components/useImages'
import { PageHead } from './Compare'
import { fmtBytes } from '../labels'

interface Facets { albums: Facet[]; tags: Facet[]; channels: Facet[]; models: Facet[]; users?: Facet[]; favorites: number; total: number; bytes: number }

// 管理员查看范围：我的 / 全部用户 / 某个用户
export function UserScope({ value, onChange, tick, noCount }: { value: string; onChange: (v: string) => void; tick?: number; noCount?: boolean }) {
  const size = noCount ? undefined : 'sm'
  const [users, setUsers] = useState<Facet[]>([])
  useEffect(() => {
    if (noCount) api<UserRow[]>('/api/users').then(l => setUsers(l.map(u => ({ name: `${u.id}|${u.display}`, count: 0 })))).catch(() => {})
    else api<Facets>('/api/facets?user=all').then(f => setUsers(f.users || [])).catch(() => {})
  }, [tick, noCount])
  if (users.length < 2 && (value === 'me' || value === '')) return null
  return <Select size={size as any} className={noCount ? "mk-scope" : "filter-sel"} value={value || 'all'} onChange={v => onChange(v === 'all' ? '' : v)}
    options={[{ value: 'me', label: '我的' }, { value: 'all', label: '全部用户' }, ...users.map(f => { const [id, name] = f.name.split('|'); return { value: id, label: name || '未知用户', hint: noCount ? undefined : String(f.count) } })]} />
}

export default function Assets() {
  const { galleryTick, toast, isAdmin, hiddenImgs, deleteImages, retentionHours } = useStore()
  const [scope, setScope] = useState('me')
  const [kind, setKind] = useState<'' | 'temp' | 'fav'>('')
  const [q, setQ] = useState('')
  const [qd, setQd] = useState('')
  const [album, setAlbum] = useState('')
  const [tag, setTag] = useState('')
  const [channel, setChannel] = useState('')
  const [model, setModel] = useState('')
  const [facets, setFacets] = useState<Facets | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [sel, setSel] = useState<number[]>([])
  const [lb, setLb] = useState<number | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 280); return () => clearTimeout(t) }, [q])
  const reloadFacets = () => api<Facets>('/api/facets' + (isAdmin ? '?user=' + (scope || 'all') : '')).then(setFacets).catch(() => {})
  useEffect(() => { reloadFacets() }, [galleryTick, tick, scope])

  const g = useImages({ fav: kind === 'fav' ? '1' : kind === 'temp' ? '0' : '', q: qd, album, tag, channel, model, user: isAdmin ? scope : '' }, galleryTick + tick)
  const sentinel = useSentinel(g.more, !!g.next)
  const images = g.images.filter(i => !hiddenImgs.has(i.id))
  const actions = useImageActions(img => { if ((kind === 'fav' && !img.favorite) || (kind === 'temp' && img.favorite)) g.remove(img.id); else g.update(img); setTick(t => t + 1) }, id => { g.remove(id); setTick(t => t + 1) })
  useEffect(() => { if (lb !== null && lb >= images.length) setLb(images.length ? images.length - 1 : null) }, [images.length])

  const filtered = !!(qd || album || tag || channel || model)
  const keep = retentionHours >= 24 && retentionHours % 24 === 0 ? `${retentionHours / 24} 天` : `${retentionHours} 小时`
  const delSel = () => { if (deleteImages(sel.map(id => images.find(x => x.id === id)!).filter(Boolean))) setSel([]) }
  const temp = facets ? facets.total - facets.favorites : 0
  const toggle = (id: number) => setSel(s => (s.includes(id) ? s.filter(x => x !== id) : [...s, id]))
  const exportZip = () => {
    if (selecting && sel.length) downloadPost('/api/images/export', { ids: sel })
    else if (selecting) { toast('先选择要导出的图片', 'info'); return }
    else downloadPost('/api/images/export', { fav: true })
    toast('正在打包下载')
  }

  return (
    <div className="page page-assets">
      <PageHead title="图库" sub={facets ? `${facets.total} 张 · ${fmtBytes(facets.bytes)}` : undefined} />

      <div className="toolbar">
        <Segmented block={false} value={kind || 'all'} onChange={v => { setKind(v === 'all' ? '' : v as any); if (v === 'temp') setAlbum('') }}
          options={[{ value: 'all', label: '全部' }, { value: 'temp', label: `临时${facets ? ' ' + temp : ''}` }, { value: 'fav', label: `已保留${facets ? ' ' + facets.favorites : ''}` }]} />
        <div className="search"><Search size={16} /><input value={q} onChange={e => setQ(e.target.value)} placeholder={isAdmin ? "搜索提示词、标签、渠道或模型" : "搜索提示词、标签或模型"} /></div>
        {isAdmin && <UserScope value={scope} onChange={setScope} tick={tick} />}
        {isAdmin && facets && facets.channels.length > 1 && <Select className="filter-sel" value={channel} placeholder="全部渠道" onChange={setChannel} options={[{ value: '', label: '全部渠道' }, ...facets.channels.map(f => ({ value: f.name, label: f.name, hint: String(f.count) }))]} />}
        {facets && facets.models.length > 1 && <Select className="filter-sel" value={model} placeholder="全部模型" onChange={setModel} options={[{ value: '', label: '全部模型' }, ...facets.models.map(f => ({ value: f.name, label: f.name, hint: String(f.count) }))]} />}
        <button className={`btn ${selecting ? 'btn-primary' : 'btn-secondary'}`} onClick={() => { setSelecting(s => !s); setSel([]) }}>
          {selecting ? <X size={16} /> : <CheckSquare size={16} />}<span>{selecting ? (sel.length ? `已选 ${sel.length}` : '取消') : '选择'}</span>
        </button>
        {selecting && <button className="btn btn-secondary" disabled={!sel.length} onClick={() => actions.asRef(sel.map(id => images.find(x => x.id === id)!).filter(Boolean))} aria-label="作为参考图"><ImagePlus size={16} /><span className="hide-xs">作为参考图</span></button>}
        {selecting && <button className="btn btn-secondary is-danger" disabled={!sel.length} onClick={delSel} aria-label="删除所选"><Trash2 size={16} /><span className="hide-xs">删除</span></button>}
        <button className="btn btn-secondary" onClick={exportZip} aria-label={selecting ? '导出所选' : '导出已保留'}><PackageOpen size={16} /><span className="hide-xs">{selecting ? '导出所选' : '导出已保留'}</span></button>
      </div>
      {retentionHours > 0 && kind !== 'fav' && (
        <p className="gal-hint"><Clock size={14} />没保留的图片生成 {keep} 后自动清理，点图片右上角的 ☆ 保留就会一直留着{selecting ? '' : '；长按或点「选择」可多选'}</p>
      )}

      {kind !== 'temp' && facets && (facets.albums.length > 0 || facets.tags.length > 0) && (
        <div className="albums">
          <button className={`chip ${!album ? 'is-on' : ''}`} onClick={() => setAlbum('')}><span>全部相册</span></button>
          {facets.albums.map(a => (
            <button key={a.name} className={`chip ${album === a.name ? 'is-on' : ''}`} onClick={() => setAlbum(album === a.name ? '' : a.name)}>
              <FolderOpen size={16} /><span>{a.name}</span><em>{a.count}</em>
            </button>
          ))}
          {facets.tags.length > 0 && <span className="albums-sep" />}
          {facets.tags.map(t => (
            <button key={t.name} className={`chip ${tag === t.name ? 'is-on' : ''}`} onClick={() => setTag(tag === t.name ? '' : t.name)}>#{t.name}</button>
          ))}
        </div>
      )}

      {g.loaded && images.length === 0 ? (
        <Empty art="stack" title={filtered ? '没有匹配的图片' : kind === 'fav' ? '还没有保留的图片' : kind === 'temp' ? '没有临时图片' : '还没有图片'} text={kind === 'fav' && !filtered ? '点图片上的 ☆ 保留，它就不会被自动清理' : undefined} />
      ) : (
        <Justified items={images} keyOf={i => i.id} aspect={i => (i.width || 1) / (i.height || 1)}
          render={(img: Img) => <ImageTile img={img} actions={actions} onOpen={() => setLb(images.findIndex(x => x.id === img.id))}
            selected={sel.includes(img.id)} onSelect={selecting ? () => toggle(img.id) : undefined} onLongPress={() => { setSelecting(true); setSel([img.id]) }} />} />
      )}
      <div ref={sentinel} className="sentinel">{g.loading && images.length > 0 && <Spinner />}</div>

      {lb !== null && images[lb] && <Lightbox list={images} index={lb} onIndex={setLb} onClose={() => setLb(null)} actions={actions}
        albums={(facets?.albums || []).map(a => a.name)} onChange={img => { g.update(img); setTick(t => t + 1) }} />}
    </div>
  )
}
