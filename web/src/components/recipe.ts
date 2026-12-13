import type { Channel, Params, RefItem, Style } from '../api'
import type { Composer } from '../store'

/** 一份可还原的生成配方：来自图片的 recipe 或任务记录 */
export interface RecipeLike {
  channel_id: number; model: string; prompt: string; params: Params
  style_id?: number; style_name?: string; style_ref?: boolean
  ref_items?: RefItem[]; ref_count?: number
}

/** 配方 → 输入框内容，同时返回没能还原的部分 */
export function recipePatch(r: RecipeLike, channels: Channel[], styles: Style[]): { patch: Partial<Composer>; miss: string[] } {
  const ch = channels.find(c => c.id === r.channel_id && c.models.includes(r.model))
  const styleOk = !r.style_id || styles.some(s => s.id === r.style_id)
  const refs = (r.ref_items || []).map(x => ({ id: x.id, url: x.url }))
  const refCount = r.ref_count ?? refs.length
  const params = { ...(r.params || {}) }
  const patch: Partial<Composer> = {
    text: r.prompt, chips: [], vars: {}, refs, params, wanted: params,
    styleId: styleOk && r.style_id ? r.style_id : null, styleRef: !!r.style_ref,
    ...(ch ? { channelId: ch.id, model: r.model } : {}),
  }
  const miss: string[] = []
  if (!ch) miss.push('原模型已不可用')
  if (!styleOk) miss.push(`风格「${r.style_name}」已删除`)
  if (refCount > refs.length) miss.push(refs.length ? `${refCount - refs.length} 张参考图已过期` : '参考图已过期')
  return { patch, miss }
}

export function patchMessage(base: string, miss: string[]) {
  return miss.length ? `${base}，${miss.join('，')}` : base
}
