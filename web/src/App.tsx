import { useEffect, useRef, useState } from 'react'
import { Sun, Moon, ArrowRight, LogOut, Monitor, CircleUser, Settings2 } from 'lucide-react'
import { api, setUnauthorizedHandler, type MeInfo } from './api'
import { StoreProvider, useStore, type Route } from './store'
import Generate from './pages/Generate'
import Compare from './pages/Compare'
import Assets from './pages/Assets'
import Settings from './pages/Settings'
import { Modal, Pop, Segmented, Spinner } from './components/ui'
import { PromptMarket } from './components/market'
import { StyleEditorHost } from './components/styles'

const nav: { r: Route; label: string }[] = [
  { r: 'generate', label: '生成' },
  { r: 'compare', label: '对比' },
  { r: 'assets', label: '图库' },
  { r: 'settings', label: '设置' },
]

export default function App() {
  const [info, setInfo] = useState<MeInfo | null>(null)
  const load = () => api<MeInfo>('/api/me').then(setInfo).catch(() => setInfo({ authed: false, register_mode: 'closed', version: '' }))
  useEffect(() => {
    setUnauthorizedHandler(() => setInfo(i => (i ? { ...i, authed: false } : i)))
    load()
  }, [])
  if (!info) return <div className="boot"><Spinner size={20} /></div>
  if (!info.authed) return <Login mode={info.register_mode} onOk={load} />
  return <StoreProvider key={info.user?.id} info={info}><Shell /></StoreProvider>
}

export function Seal({ size = 28 }: { size?: number }) {
  return (
    <svg className="seal" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M21.75 6.04 L22.80 6.65 L23.78 7.36 L24.69 8.18 L25.50 9.09 L26.23 10.10 L26.84 11.17 L27.34 12.31 L27.72 13.51 L27.97 14.74 L28.09 16.00 L28.07 17.27 L27.92 18.53 L27.63 19.78 L27.21 20.99 L26.66 22.15 L25.99 23.26 L25.20 24.28 L24.30 25.22 L23.31 26.06 L22.23 26.78 L21.07 27.39 L19.86 27.87 L18.60 28.22 L17.31 28.43 L16.00 28.50 L14.69 28.43 L13.40 28.22 L12.14 27.87 L10.93 27.39 L9.77 26.78 L8.69 26.06 L7.70 25.22 L6.80 24.28 L6.01 23.26 L5.34 22.15 L4.79 20.99 L4.37 19.78 L4.08 18.53 L3.93 17.27 L3.91 16.00 L4.03 14.74 L4.28 13.51 L4.66 12.31 L5.16 11.17 L5.77 10.10 L6.50 9.09 L7.31 8.18 L8.22 7.36 L9.20 6.65 L10.25 6.04 L10.75 6.91 L9.87 7.56 L9.06 8.29 L8.34 9.10 L7.71 9.97 L7.17 10.90 L6.74 11.88 L6.42 12.89 L6.20 13.92 L6.09 14.96 L6.09 16.00 L6.19 17.03 L6.40 18.04 L6.71 19.02 L7.11 19.96 L7.61 20.85 L8.19 21.68 L8.85 22.44 L9.58 23.13 L10.37 23.74 L11.23 24.27 L12.12 24.71 L13.06 25.05 L14.02 25.30 L15.01 25.45 L16.00 25.50 L16.99 25.45 L17.98 25.30 L18.94 25.05 L19.88 24.71 L20.77 24.27 L21.63 23.74 L22.42 23.13 L23.15 22.44 L23.81 21.68 L24.39 20.85 L24.89 19.96 L25.29 19.02 L25.60 18.04 L25.81 17.03 L25.91 16.00 L25.91 14.96 L25.80 13.92 L25.58 12.89 L25.26 11.88 L24.83 10.90 L24.29 9.97 L23.66 9.10 L22.94 8.29 L22.13 7.56 L21.25 6.91Z" fill="currentColor" />
      <circle cx="16" cy="16" r="3" fill="currentColor" />
    </svg>
  )
}

const themeNext: Record<string, 'light' | 'dark' | 'system'> = { light: 'dark', dark: 'system', system: 'light' }
const themeName: Record<string, string> = { light: '浅色', dark: '深色', system: '跟随系统' }

function Shell() {
  const { route, go, toasts, setTheme, theme, me } = useStore()
  const [menu, setMenu] = useState(false)
  const acct = useRef<HTMLButtonElement>(null)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const f = () => setScrolled(window.scrollY > 4)
    f(); window.addEventListener('scroll', f, { passive: true })
    return () => window.removeEventListener('scroll', f)
  }, [])
  const ThemeIcon = theme === 'system' ? Monitor : theme === 'dark' ? Moon : Sun
  const Page = { generate: Generate, compare: Compare, assets: Assets, settings: Settings }[route]
  const logout = async () => { await api('/api/logout', { method: 'POST' }); location.reload() }
  return (
    <div className={`shell route-${route}`}>
      <header className={`topbar ${scrolled ? 'is-scrolled' : ''}`}>
        <button className="brand" onClick={() => go('generate')} aria-label="影室"><Seal /><b>影室</b></button>
        <nav className="nav">
          {nav.map(n => (
            <button key={n.r} className={`nav-item ${route === n.r ? 'is-on' : ''}`} onClick={() => go(n.r)}>{n.label}</button>
          ))}
        </nav>
        <div className="top-actions">
          <button className="icon-btn hide-xs" onClick={() => setTheme(themeNext[theme])} aria-label={`主题：${themeName[theme]}，点击切换到${themeName[themeNext[theme]]}`} title={`主题：${themeName[theme]} · 点击切换到${themeName[themeNext[theme]]}`}><ThemeIcon size={18} /></button>
          <button className="icon-btn hide-xs" onClick={logout} aria-label="退出登录" title="退出登录"><LogOut size={18} /></button>
          <button ref={acct} className="icon-btn show-xs" onClick={() => setMenu(m => !m)} aria-label="账户与主题"><CircleUser size={20} /></button>
        </div>
      </header>
      <Pop anchor={acct} open={menu} onClose={() => setMenu(false)} width={248}>
        <div className="acct">
          <div className="acct-name">{me.display || me.username}</div>
          <Segmented size="sm" value={theme} onChange={v => setTheme(v as any)} options={[{ value: 'system', label: '系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]} />
          <button className="menu-item" onClick={() => { setMenu(false); sessionStorage.setItem('studio.settab', 'me'); go('settings') }}><Settings2 size={14} /><span className="menu-label">个人设置</span></button>
          <button className="menu-item" onClick={logout}><LogOut size={14} /><span className="menu-label">退出登录</span></button>
        </div>
      </Pop>
      <main className="main"><Page key={route} /></main>
      <PromptMarket />
      <StyleEditorHost />
      <ApplyChoice />
      <div className="toasts">{toasts.map(t => (
        <div key={t.id} className={`toast is-${t.kind} ${t.action ? 'has-action' : ''}`}>
          <span className="toast-text">{t.text}</span>
          {t.action && <button className="toast-act" onClick={t.action.fn}>{t.action.label}</button>}
        </div>
      ))}</div>
    </div>
  )
}

/** 套用提示词时输入框里已有内容：替换还是追加 */
function ApplyChoice() {
  const { applyAsk, setApplyAsk, composer } = useStore()
  if (!applyAsk) return null
  const cur = [composer.text.trim(), ...composer.chips].filter(Boolean).join('，')
  const refs = composer.refs.length
  return (
    <Modal open onClose={() => setApplyAsk(null)} title={`套用${applyAsk.title}`} className="ask-modal"
      footer={<>
        <button className="btn btn-secondary" onClick={() => applyAsk.onPick('append')}>追加到末尾</button>
        <button className="btn btn-primary" onClick={() => applyAsk.onPick('replace')}>替换</button>
      </>}>
      <p className="ask-text">输入框里已有内容{refs ? `和 ${refs} 张参考图` : ''}。替换会覆盖现有提示词，追加会接在后面；之后都可以撤销。</p>
      {cur && <div className="ask-cur"><span className="field-label">当前</span><p>{cur}</p></div>}
      <div className="ask-cur"><span className="field-label">将套用</span><p>{applyAsk.preview}</p></div>
    </Modal>
  )
}

function Login({ mode, onOk }: { mode: MeInfo['register_mode']; onOk: () => void }) {
  const [reg, setReg] = useState(false)
  const [name, setName] = useState('')
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [code, setCode] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const canReg = mode !== 'closed'
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (reg && pw !== pw2) { setErr('两次输入的密码不一致'); return }
    setBusy(true); setErr('')
    try {
      if (reg) await api('/api/register', { body: { username: name.trim(), password: pw, invite: code.trim().toUpperCase() } })
      else await api('/api/login', { body: { username: name.trim(), password: pw } })
      onOk()
    } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const ready = name.trim() && pw && (!reg || (pw2 && (mode !== 'invite' || code.trim())))
  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <Seal size={48} />
        <h1>影室</h1>
        <input className="input" autoFocus autoComplete="username" placeholder="用户名" value={name} onChange={e => setName(e.target.value)} />
        <input className="input" type="password" autoComplete={reg ? 'new-password' : 'current-password'} placeholder="密码" value={pw} onChange={e => setPw(e.target.value)} />
        {reg && <input className="input" type="password" autoComplete="new-password" placeholder="确认密码" value={pw2} onChange={e => setPw2(e.target.value)} />}
        {reg && mode === 'invite' && <input className="input input-code" placeholder="邀请码" value={code} onChange={e => setCode(e.target.value)} />}
        {err && <div className="login-err">{err}</div>}
        <button className="btn btn-primary btn-block" disabled={busy || !ready}>{busy ? <Spinner /> : <>{reg ? '注册' : '登录'}<ArrowRight size={16} /></>}</button>
        {canReg && <button type="button" className="login-switch" onClick={() => { setReg(!reg); setErr('') }}>{reg ? '已有账号，去登录' : '没有账号？注册'}</button>}
      </form>
    </div>
  )
}
