{
window.__ModuleLoader__.load({
  id: 'dsh-super-fat-fish-frontend',
  factory: require => ({
    name: 'super-fat-fish-frontend',
    inject: ['slots', 'remoteAccess'],
    apply(ctx) {
      const React = require('react')
      const { createElement: h, useEffect, useRef, useState } = React
      const panelId = 'super-fat-fish-persona'
      const zh = navigator.language.toLowerCase().startsWith('zh')
      const t = (en, cn) => zh ? cn : en

      function Panel() {
        const [device, setDevice] = useState({ state: 'connecting' })
        const [error, setError] = useState('')
        const [invite, setInvite] = useState('')
        const [pairing, setPairing] = useState(false)
        const [sessionId, setSessionId] = useState()
        const [limited, setLimited] = useState(false)
        const [history, setHistory] = useState([])
        const [turns, setTurns] = useState({})
        const [draft, setDraft] = useState('')
        const draftKey = 'super-fat-fish.persona.unsent'
        const [pending, setPending] = useState(() => loadDraft(draftKey))
        const [sending, setSending] = useState(false)
        const [busyCall, setBusyCall] = useState()
        const [startingOver, setStartingOver] = useState(0)
        const subscriptions = useRef(new Map())
        const cursor = useRef(0)
        const loadedSession = useRef()
        const currentTurns = useRef(turns)
        const loadingHistory = useRef(false)
        currentTurns.current = turns
        const view = useRef()

        function updateTurn(turnId, update) {
          setTurns(items => {
            const previous = items[turnId]
            if (terminal(previous?.status) && update.status && !terminal(update.status)) return items
            const turn = { ...previous, ...update }
            if (terminal(turn.status)) turn.disconnected = false
            return { ...items, [turnId]: turn }
          })
        }

        async function syncHistory(signal) {
          if (loadingHistory.current) return
          loadingHistory.current = true
          try {
            let page
            do {
              const response = await call({ action: 'history', after: cursor.current, limit: 100 }, signal)
              page = response.items
              if (!Array.isArray(page)) throw new Error(t('Invalid history response.', '历史记录格式无效。'))
              const next = page.filter(row => Number.isSafeInteger(row.sequence) && row.sequence > cursor.current)
              if (!next.length) return
              cursor.current = Math.max(...next.map(row => row.sequence))
              setHistory(items => mergeHistory(items, next))
            } while (page.length >= 100 && !signal?.aborted)
          } finally {
            loadingHistory.current = false
          }
        }

        function adoptSession(id) {
          if (typeof id !== 'string') return
          if (loadedSession.current && loadedSession.current !== id) {
            for (const stream of subscriptions.current.values()) stream.abort()
            subscriptions.current.clear()
            cursor.current = 0
            setHistory([])
            setTurns({})
          }
          loadedSession.current = id
          setSessionId(id)
        }

        function observe(turnId, snapshots) {
          if (subscriptions.current.has(turnId)) return
          const controller = new AbortController()
          const signal = controller.signal
          subscriptions.current.set(turnId, controller)
          updateTurn(turnId, { disconnected: false })
          let ended = false
          let polling = false
          const poll = async () => {
            if (polling || ended) return
            polling = true
            try {
              const snapshot = await call({ action: 'turn', turnId }, signal)
              if (!ended) updateTurn(turnId, snapshot)
            } catch {
              // The event stream and manual refresh still work when snapshots are unavailable.
            } finally { polling = false }
          }
          const interval = snapshots && setInterval(poll, 2500)
          if (snapshots) void poll()
          void (async () => {
            try {
              for (let attempt = 0; attempt < 2 && !ended; attempt++) {
                let answer = ''
                try {
                  const response = await request({ action: 'events', turnId }, signal)
                  for await (const event of readLines(response)) {
                    if (event.error) throw new Error(event.error)
                    if (event.disconnected) break
                    if (typeof event.delta === 'string') answer += event.delta
                    if (typeof event.answer === 'string') answer = event.answer
                    updateTurn(turnId, { ...event, ...(answer ? { answer } : {}), disconnected: false })
                    if (terminal(event.status)) {
                      ended = true
                      if (snapshots) await syncHistory(signal).catch(() => {})
                    }
                  }
                } catch {
                  if (signal.aborted) return
                }
                if (ended || signal.aborted || !snapshots || attempt > 0) break
                try {
                  const snapshot = await call({ action: 'turn', turnId }, signal)
                  updateTurn(turnId, snapshot)
                  await syncHistory(signal)
                  ended = terminal(snapshot.status)
                } catch {
                  break
                }
              }
              if (!ended && !signal.aborted) updateTurn(turnId, { disconnected: true })
            } finally {
              if (interval) clearInterval(interval)
              if (subscriptions.current.get(turnId) === controller) subscriptions.current.delete(turnId)
            }
          })()
        }

        useEffect(() => {
          const controller = new AbortController()
          const refresh = () => {
            void call({ action: 'status' }, controller.signal).then(setDevice, err => {
              if (!controller.signal.aborted) setError(err.message)
            })
          }
          refresh()
          const timer = setInterval(refresh, 3000)
          return () => { controller.abort(); clearInterval(timer) }
        }, [])

        useEffect(() => {
          if (device.state !== 'online') return
          const controller = new AbortController()
          const signal = controller.signal
          void (async () => {
            try {
              const session = await call({ action: 'session' }, signal)
              setLimited(false)
              adoptSession(session.sessionId)
              const ids = new Set([
                session.activeTurnId,
                ...(session.pendingTurnIds ?? []),
                ...(session.approvals ?? []).map(approval => approval.turnId),
              ])
              for (const id of ids) if (typeof id === 'string') observe(id, true)
              await syncHistory(signal)
            } catch (err) {
              if (signal.aborted) return
              if ([400, 403, 404].includes(err.centralCode)) {
                setLimited(true)
                for (const [id, turn] of Object.entries(currentTurns.current)) {
                  if (!terminal(turn.status)) observe(id, false)
                }
              } else setError(err.message)
            }
          })()
          return () => {
            controller.abort()
            for (const stream of subscriptions.current.values()) stream.abort()
            subscriptions.current.clear()
          }
        }, [device.state, device.nodeId, startingOver])

        useEffect(() => {
          const element = view.current
          if (element && element.scrollHeight - element.scrollTop - element.clientHeight < 320) {
            element.scrollTop = element.scrollHeight
          }
        }, [history, turns, pending])

        async function pair(event) {
          event.preventDefault()
          setPairing(true)
          setError('')
          try {
            const result = await call({ action: 'pair', invitation: invite })
            setDevice(result)
          } catch (err) { setError(err.message) }
          finally { setInvite(''); setPairing(false) }
        }

        async function send(event) {
          event?.preventDefault()
          if (sending || device.state !== 'online' || (!pending && !draft.trim())) return
          const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
            byte => byte.toString(16).padStart(2, '0')).join('')
          const message = pending ?? { text: draft, requestId: requestId(), sessionId }
          setPending(message)
          try { sessionStorage.setItem(draftKey, JSON.stringify(message)) } catch {}
          setSending(true)
          setError('')
          try {
            const turn = await call({ action: 'send', ...message })
            if (!turn.turnId) throw new Error(t('Central did not confirm the message.', '中央未确认消息。'))
            adoptSession(turn.sessionId ?? message.sessionId)
            updateTurn(turn.turnId, { ...turn, input: message.text })
            if (terminal(turn.status) && !limited) void syncHistory().catch(() => {})
            observe(turn.turnId, !limited)
            setDraft('')
            setPending(undefined)
            try { sessionStorage.removeItem(draftKey) } catch {}
          } catch (err) { setError(err.message) }
          finally { setSending(false) }
        }

        async function act(input, turnId) {
          const key = input.callId ?? turnId
          setBusyCall(key)
          setError('')
          try {
            const result = await call(input)
            if (input.action === 'stop') updateTurn(turnId, result)
            else {
              const snapshot = await call({ action: 'turn', turnId })
              updateTurn(turnId, snapshot)
            }
          } catch (err) { setError(err.message) }
          finally { setBusyCall(undefined) }
        }

        const durableRoles = new Set(history.map(row => `${row.turnId}/${row.role}`))
        return h('section', { className: 'sff-persona', 'aria-label': 'Persona' },
          h('style', null, styles),
          h('header', null,
            h('h1', null, 'Persona'),
            h('div', { className: 'sff-connection', role: 'status' },
              h('span', { 'data-state': device.state }),
              device.label ?? t('Device', '设备'), ' · ', stateLabel(device.state, t),
              device.nodeId && h('code', { title: device.nodeId }, device.nodeId.slice(0, 8)),
            ),
            device.state === 'online' && h('button', { type: 'button', onClick: () => {
              setError('')
              setStartingOver(value => value + 1)
            } }, t('Refresh', '刷新')),
          ),
          error && h('p', { className: 'sff-error', role: 'alert' }, error),
          device.error && !error && h('p', { className: 'sff-error' }, device.error),
          device.state !== 'online' && device.state !== 'connecting' && h('form', { className: 'sff-pair', onSubmit: pair },
            h('label', { htmlFor: 'sff-invite' }, t('Device invitation', '设备邀请')),
            h('textarea', { id: 'sff-invite', value: invite, spellCheck: false, autoComplete: 'off', maxLength: 16384,
              onChange: event => setInvite(event.target.value), placeholder: t('Paste the JSON invitation', '粘贴 JSON 邀请') }),
            h('button', { type: 'submit', disabled: pairing || !invite.trim() }, t('Connect device', '连接设备')),
          ),
          limited && device.state === 'online' && h('p', { className: 'sff-notice' },
            t('Central session details are unavailable. New messages and live replies are still available.',
              '中央会话详情暂不可用，仍可发送新消息并接收实时回复。')),
          device.toolsAvailable && h(DeviceTools),
          h('div', { ref: view, className: 'sff-transcript', role: 'log', 'aria-label': t('Conversation', '对话') },
            ...history.map(row => {
              const text = historyText(row)
              return text ? messageCard(h, t, row.role, text, row.sequence) : null
            }),
            ...Object.entries(turns).map(([id, turn]) => {
              const showReply = !durableRoles.has(`${id}/assistant`)
              const active = !terminal(turn.status)
              const approvals = (turn.calls ?? []).filter(call => call.approval && !call.receipt)
              return h('div', { key: id },
                turn.input && !durableRoles.has(`${id}/user`) && messageCard(h, t, 'user', turn.input),
                showReply && turn.answer && messageCard(h, t, 'assistant', turn.answer),
                (active || turn.status === 'failed' || turn.status === 'cancelled') && h('div', { className: 'sff-turn-status' },
                  turn.disconnected ? t('Live connection interrupted', '实时连接中断') : stateLabel(turn.status, t),
                  turn.disconnected && device.state === 'online' && h('button', { type: 'button', onClick: () => observe(id, !limited) },
                    t('Reconnect reply', '重新接收回复')),
                  active && !limited && device.state === 'online' && h('button', {
                    type: 'button', disabled: busyCall === id, onClick: () => act({ action: 'stop', turnId: id }, id),
                  }, t('Stop reply', '停止回复')),
                ),
                active && !limited && approvals.map(({ callId, approval }) => h('div', { className: 'sff-approval', key: callId },
                  h('strong', null, t('Tool approval', '工具审批')),
                  h('div', null, [approval.device?.label ?? approval.device?.nodeId ?? approval.nodeId
                    ?? approval.tool?.serverKey?.replace(/^dsh-/, ''), approval.tool?.displayName ?? approval.tool?.name ?? approval.tool?.id].filter(Boolean).join(' · ')),
                  h('pre', null, typeof approval.summary === 'string' ? approval.summary
                    : JSON.stringify(approval.arguments ?? approval.args ?? {}, null, 2).slice(0, 2000)),
                  ...['approve', 'deny'].map(decision => h('button', {
                    key: decision, type: 'button', disabled: busyCall === callId || device.state !== 'online',
                    onClick: () => act({ action: 'decide', callId, decision }, id),
                  }, decision === 'approve' ? t('Allow once', '允许一次') : t('Deny', '拒绝'))),
                )),
              )
            }),
            pending && messageCard(h, t, 'user', pending.text),
          ),
          device.state === 'online' && h('form', { className: 'sff-compose', onSubmit: send },
            h('textarea', { 'aria-label': t('Message Persona', '给 Persona 发消息'),
              placeholder: t('Message Persona', '给 Persona 发消息'), value: pending ? '' : draft,
              maxLength: 100000, onChange: event => setDraft(event.target.value), disabled: !!pending }),
            h('div', { className: 'sff-send-controls' },
              h('button', { type: 'submit', disabled: sending || (!pending && !draft.trim()) },
                sending ? t('Sending…', '发送中…') : pending ? t('Retry send', '重试发送') : t('Send', '发送')),
              pending && !sending && h('button', { type: 'button', onClick: () => {
                setPending(undefined)
                setDraft('')
                setError('')
                try { sessionStorage.removeItem(draftKey) } catch {}
              } }, t('Clear pending message', '清除待确认消息')),
            ),
          ),
        )
      }

      function DeviceTools() {
        const [status, setStatus] = useState()
        const [enabled, setEnabled] = useState(false)
        const [workspace, setWorkspace] = useState('')
        const [saving, setSaving] = useState(false)
        const [error, setError] = useState('')
        const edited = useRef(false)
        useEffect(() => {
          const controller = new AbortController()
          const refresh = () => {
            void call({ action: 'tools.status' }, controller.signal).then(result => {
              setStatus(result)
              if (!edited.current) {
                setEnabled(result.selected)
                setWorkspace(result.workspaceId ?? '')
              }
            }, () => {})
          }
          refresh()
          const timer = setInterval(refresh, 3000)
          return () => { controller.abort(); clearInterval(timer) }
        }, [])
        if (!status) return null
        async function save(event) {
          event.preventDefault()
          setSaving(true)
          setError('')
          try {
            const result = await call({ action: 'tools.configure', workspaceId: enabled ? workspace : null })
            setStatus(result)
            edited.current = false
          } catch (err) { setError(err.message) }
          finally { setSaving(false) }
        }
        return h('details', { className: 'sff-tools' },
          h('summary', null, t('Device tools', '设备工具')),
          h('form', { onSubmit: save },
            h('label', null, h('input', { type: 'checkbox', checked: enabled, onChange: event => {
              edited.current = true
              setEnabled(event.target.checked)
            } }), ' ', t('Share read_note', '共享 read_note')),
            h('label', null, t('Workspace', '工作区'), ' ', h('select', {
              value: workspace, disabled: !enabled, onChange: event => {
                edited.current = true
                setWorkspace(event.target.value)
              },
            },
            h('option', { value: '' }, status.selected && !status.workspaceId
              ? t('Configured in profile', '由配置文件指定') : t('Choose a workspace', '选择工作区')),
            ...status.candidates.map(candidate => h('option', { value: candidate.id, key: candidate.id },
              candidate.title + ' · ' + candidate.path)))),
            h('button', { type: 'submit', disabled: saving || (enabled && !workspace) }, t('Save tools', '保存工具')),
          ),
          h('p', { role: 'status' }, status.confirmed
            ? t(`Central confirmed ${status.confirmed.count} tool(s)`, `中央已确认 ${status.confirmed.count} 个工具`)
            : status.error ?? ({
              offline: t('Device offline', '设备离线'), pending: t('Waiting for central confirmation', '等待中央确认'),
              failed: t('Central synchronization failed', '中央同步失败'),
            })[status.sync]),
          status.confirmed && h('code', { title: status.confirmed.revision }, status.confirmed.revision.slice(0, 12)),
          error && h('p', { role: 'alert', className: 'sff-error' }, error),
        )
      }

      function Icon({ size }) {
        return h('span', { 'aria-hidden': true, style: { fontSize: size, fontWeight: 650 } }, 'P')
      }

      ctx.remoteAccess.whenAccess('superFatFish/device', function* () {
        yield ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panelId }, Panel))
        yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: panelId, order: 10, label: () => 'Persona',
        }, Icon))
      })
    },
  }),
})

async function request(input, signal) {
  const response = await fetch(new URL('api/super-fat-fish/action', document.baseURI), {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input), signal,
  })
  if (response.ok) return response
  const payload = await response.json().catch(() => ({}))
  throw Object.assign(new Error(payload.error ?? `DSH returned HTTP ${response.status}.`), { centralCode: payload.centralCode })
}

async function call(input, signal) {
  return (await request(input, signal)).json()
}

async function* readLines(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let cut
      while ((cut = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 1)
        if (line) yield JSON.parse(line)
      }
    }
    if (buffer.length) yield JSON.parse(buffer + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function loadDraft(key) {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key))
    if (typeof draft?.text === 'string' && typeof draft?.requestId === 'string') return draft
  } catch {}
}

function mergeHistory(previous, next) {
  return [...new Map([...previous, ...next].map(row => [row.sequence, row])).values()]
    .sort((a, b) => a.sequence - b.sequence)
}

function terminal(status) {
  return ['completed', 'failed', 'cancelled'].includes(status)
}

function historyText(row) {
  if (typeof row.body === 'string') return row.body
  if (Array.isArray(row.body?.content)) return row.body.content.filter(block => block.type === 'text')
    .map(block => block.text).join('')
  return ''
}

function stateLabel(state, t) {
  return ({
    connecting: t('Connecting', '连接中'), online: t('Online', '在线'), offline: t('Offline', '离线'),
    unpaired: t('Unpaired', '未配对'), queued: t('Queued', '已排队'), running: t('Responding', '回复中'),
    failed: t('Failed', '失败'), cancelled: t('Stopped', '已停止'),
  })[state] ?? t('Waiting', '等待中')
}

function messageCard(h, t, role, text, key) {
  return h('article', { className: `sff-message sff-${role === 'user' ? 'user' : 'assistant'}`, key },
    h('strong', null, role === 'user' ? t('You', '你') : 'Persona'), h('div', null, text))
}

const styles = `
.sff-persona { --sff-line: color-mix(in srgb,currentColor 18%,transparent); --sff-tint: color-mix(in srgb,currentColor 5%,transparent); color:inherit; box-sizing:border-box; width:min(100%,880px); height:100%; min-height:0; padding:20px clamp(12px,3vw,28px); margin:auto; display:flex; flex-direction:column; gap:12px; font:inherit; }
.sff-persona header { display:flex; align-items:center; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--sff-line); padding-bottom:12px; }
.sff-persona h1 { font-size:1.25rem; margin:0 auto 0 0; font-weight:650; }
.sff-connection { display:flex; align-items:center; gap:6px; font-size:.85rem; }
.sff-connection span { width:7px; height:7px; border-radius:50%; background:#b78129; }
.sff-connection span[data-state=online] { background:#4b9661; }
.sff-connection code { opacity:.7; }
.sff-persona textarea,.sff-persona button { color:inherit; font:inherit; border:1px solid var(--sff-line); border-radius:8px; background:var(--sff-tint); }
.sff-persona textarea { box-sizing:border-box; padding:10px; resize:vertical; min-height:44px; }
.sff-persona button { cursor:pointer; padding:7px 12px; }
.sff-persona button:disabled { cursor:default; opacity:.55; }
.sff-pair { display:grid; align-self:start; width:min(100%,520px); gap:8px; }
.sff-pair textarea { min-height:90px; }
.sff-pair button { justify-self:start; }
.sff-transcript { min-height:0; flex:1; overflow:auto; overflow-wrap:anywhere; }
.sff-message { margin:8px 0 14px; padding:10px 14px; border:1px solid var(--sff-line); border-radius:10px; max-width:90%; }
.sff-message div { white-space:pre-wrap; margin-top:4px; }
.sff-message strong { font-size:.82rem; }
.sff-user { margin-left:auto; background:var(--sff-tint); width:fit-content; }
.sff-assistant { margin-right:auto; width:fit-content; }
.sff-turn-status { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin:0 0 14px; font-size:.85rem; }
.sff-approval { border:1px solid var(--sff-line); border-radius:8px; padding:12px; margin-bottom:12px; }
.sff-approval pre { white-space:pre-wrap; }
.sff-approval button + button { margin-left:8px; }
.sff-compose { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:8px; flex-shrink:0; align-items:end; }
.sff-compose button { min-height:44px; }
.sff-send-controls { display:flex; gap:8px; flex-wrap:wrap; }
.sff-tools summary { cursor:pointer; }
.sff-tools form { display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding-top:8px; }
.sff-tools select { max-width:min(400px,60vw); color:inherit; background:Canvas; font:inherit; }
.sff-tools p { margin:6px 0; font-size:.85rem; }
.sff-notice,.sff-error { padding:8px 10px; margin:0; border:1px solid var(--sff-line); border-radius:8px; font-size:.88rem; }
.sff-error { border-color:#bc665b; }
`
}
