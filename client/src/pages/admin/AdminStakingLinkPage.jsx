import { useEffect, useState } from 'react'
import { api } from '../../api'
import { useAdminAuth } from '../../adminStore'
import { socket } from '../../socket'
import { formatBdDateTime } from '../../utils/bdTime'

function normalizePreviewUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    lower.startsWith('blob:')
  ) {
    return null
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null
    return trimmed
  }
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

export default function AdminStakingLinkPage() {
  const { token } = useAdminAuth()

  const [url, setUrl] = useState('/')
  const [label, setLabel] = useState('Start Staking')
  const [visible, setVisible] = useState(true)
  const [updatedAt, setUpdatedAt] = useState(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedMsg, setSavedMsg] = useState('')
  const [errorMsg, setErrorMsg] = useState('')

  useEffect(() => {
    let active = true
    async function loadConfig() {
      if (!token) return
      setLoading(true)
      setErrorMsg('')
      try {
        const res = await api(token).get('/api/admin/staking-link')
        if (!active) return
        setUrl(res.data?.url || '/')
        setLabel(res.data?.label || 'Start Staking')
        setVisible(res.data?.visible !== false)
        setUpdatedAt(res.data?.updated_at || null)
      } catch (err) {
        if (!active) return
        setErrorMsg(err?.response?.data?.error || 'Failed to load Start Staking link settings')
      } finally {
        if (active) setLoading(false)
      }
    }
    loadConfig()
    return () => {
      active = false
    }
  }, [token])

  useEffect(() => {
    const handleLiveUpdate = (payload) => {
      if (payload?.type !== 'staking_link' || !payload?.stakingLink) return
      setUrl(payload.stakingLink.url || '/')
      setLabel(payload.stakingLink.label || 'Start Staking')
      setVisible(payload.stakingLink.visible !== false)
      setUpdatedAt(payload.stakingLink.updated_at || new Date().toISOString())
    }
    socket.on('site_config_updated', handleLiveUpdate)
    return () => {
      socket.off('site_config_updated', handleLiveUpdate)
    }
  }, [])

  const handleSave = async (e) => {
    e.preventDefault()
    if (!token || saving) return
    setSavedMsg('')
    setErrorMsg('')

    const preview = normalizePreviewUrl(url)
    if (!preview) {
      setErrorMsg('Please enter a valid http(s) URL or relative path starting with /')
      return
    }

    setSaving(true)
    try {
      const res = await api(token).put('/api/admin/staking-link', {
        url: preview,
        label: label.trim() || 'Start Staking',
        visible
      })
      setUrl(res.data?.url || preview)
      setLabel(res.data?.label || 'Start Staking')
      setVisible(res.data?.visible !== false)
      setUpdatedAt(res.data?.updated_at || new Date().toISOString())
      setSavedMsg('Start Staking link saved and updated live on homepage!')
    } catch (err) {
      setErrorMsg(err?.response?.data?.error || 'Failed to save Start Staking link')
    } finally {
      setSaving(false)
    }
  }

  const handlePreview = () => {
    setErrorMsg('')
    const preview = normalizePreviewUrl(url)
    if (!preview) {
      setErrorMsg('Enter a valid URL before previewing')
      return
    }
    window.open(preview, '_blank', 'noopener,noreferrer')
  }

  if (loading) {
    return <div className="p-6 text-slate-500">Loading Start Staking link settings...</div>
  }

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <div className="text-xs uppercase tracking-[0.25em] text-slate-400 font-semibold">Admin</div>
        <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 mt-1">Start Staking Link</h1>
        <p className="text-slate-500 text-sm mt-1">
          Update the redirect URL of the Start Staking button displayed on the main landing page at any time.
        </p>
      </div>

      <form
        onSubmit={handleSave}
        className="bg-white rounded-3xl shadow-sm border border-slate-200 p-6 sm:p-8 space-y-6"
      >
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div>
            <div className="text-xs font-bold uppercase tracking-wider text-amber-600">
              Homepage Button Link
            </div>
            <h2 className="text-xl font-bold text-slate-900 mt-1">Start Staking Button</h2>
            <p className="text-sm text-slate-500 mt-1">
              Set the URL for the <strong>{label.trim() || 'Start Staking'}</strong> button on the home page. Clicking the button navigates/reloads directly to this link.
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="text-xs font-semibold text-slate-600">
              {visible ? 'Show on Home' : 'Hidden'}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={visible}
              onClick={() => {
                setVisible(prev => !prev)
                setSavedMsg('')
              }}
              className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-amber-500 focus:ring-offset-2 ${
                visible ? 'bg-emerald-500' : 'bg-slate-300'
              }`}
              title="Toggle visibility on landing page"
            >
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                  visible ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        </div>

        <div>
          {visible ? (
            <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-semibold">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              Visible on Home
            </span>
          ) : (
            <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-600 text-xs font-semibold">
              <span className="w-2 h-2 rounded-full bg-slate-400" />
              Hidden on Home
            </span>
          )}
        </div>

        {savedMsg && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-700 font-medium">
            {savedMsg}
          </div>
        )}

        {errorMsg && (
          <div className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm text-rose-700 font-medium">
            {errorMsg}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div className="md:col-span-8 space-y-1.5">
            <label
              htmlFor="staking-target-url"
              className="block text-xs font-bold uppercase tracking-wider text-slate-500"
            >
              Target Link URL
            </label>
            <input
              id="staking-target-url"
              type="text"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value)
                setSavedMsg('')
              }}
              placeholder="https://example.com/staking"
              className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900 outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/25 transition"
            />
          </div>

          <div className="md:col-span-4 space-y-1.5">
            <label
              htmlFor="staking-button-label"
              className="block text-xs font-bold uppercase tracking-wider text-slate-500"
            >
              Button Text
            </label>
            <input
              id="staking-button-label"
              type="text"
              maxLength={60}
              value={label}
              onChange={(e) => {
                setLabel(e.target.value)
                setSavedMsg('')
              }}
              placeholder="Start Staking"
              className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900 outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/25 transition"
            />
          </div>
        </div>

        <p className="text-xs text-slate-400">
          Supports full URLs (e.g. <code className="text-slate-600">https://...</code>) or internal paths (e.g. <code className="text-slate-600">/dashboard</code>). Clicking the button on the landing page reloads/navigates directly to this link in the same window.
        </p>

        <div className="pt-4 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="text-xs text-slate-400">
            Last updated:{' '}
            <span className="text-slate-600 font-medium">
              {updatedAt
                ? formatBdDateTime(updatedAt, { includeSeconds: true, showZone: true })
                : 'Default setting'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handlePreview}
              className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold transition cursor-pointer"
            >
              Preview Link
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-sm font-bold shadow-sm transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {saving ? 'Saving...' : 'Save Start Staking Link'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
