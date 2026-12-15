typescript
import { callNativeMethod } from '@valenced/modules/native'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

declare const plugin: any
declare const valenced: any

const DefaultSettings = {
  showChatButton: true,
  enableCommand: true,
  confirmSend: true,
}

interface PreviewData {
  path: string
  name: string
  durationSecs: number
  waveform: string
  fileSize: number
  channelId: string
}

interface ConvertingState {
  visible: boolean
  name: string
  durationText: string
  isAudio: boolean
  progress: number
  statusText: string
  jobId: string | null
}

let RestAPI: any = null
let selectedChannelStores: any[] = []
let RTCConnectionStore: any = null
let ChannelStore: any = null
let PermissionStore: any = null
let DiscordPermissions: any = null
let PendingReplyStore: any = null
let FluxDispatcher: any = null
let FileModule: any = null
let VideoIconComp: any = null
let activeStorage: any = null
let runtimeSettingsOverride: Record<string, boolean> = {}
let builtInCommandsRef: any[] | null = null
let registeredCommandIds: string[] = []
let rightActionsHooked = false
let chooserModalOpen = false
let convertingModalOpen = false
let previewModalOpen = false
let errorModalOpen = false
let isSending = false
let pendingOpenTimer: any = null
let lastObservedStoreChannelId: string | null = null
let lastSelectAt = 0
let lastFluxChannelId: string | null = null
let lastFluxAt = 0
let lastRenderedChannelId: string | null = null
let lastRenderedAt = 0
let lastValidChannelId: string | null = null
const subscribedDispatchers = new Set<any>()
type ModalHostApi = {
  openChooser: (cid: string | null) => void
  openError: (msg: string) => void
  openPreview: (fileInfo: any) => void
}
const mountedModalHosts: ModalHostApi[] = []

function getActiveModalHost(): ModalHostApi | null {
  return mountedModalHosts.length > 0 ? mountedModalHosts[mountedModalHosts.length - 1] : null
}

const patches: Array<() => void> = []

function showToast(keySuffix: string, text: string) {
  setTimeout(() => {
    try {
      const ToastActionCreators = valenced.discord?.actions?.ToastActionCreators
      if (ToastActionCreators?.open) {
        ToastActionCreators.open(`VIDEOVM_${keySuffix}_${Date.now()}`, { text })
      }
    } catch {}
  }, 0)
}

function getSettings(storage: any) {
  let stored: any = {}
  try {
    stored = (typeof storage?.get === 'function' ? storage.get() : null) || storage?.cache || {}
  } catch {
    stored = storage?.cache || {}
  }
  return Object.assign({}, DefaultSettings, stored, runtimeSettingsOverride)
}

function isSnowflake(v: unknown): v is string {
  return typeof v === 'string' && /^\d{17,21}$/.test(v)
}

function readStoreChannelId(): string | null {
  for (const s of selectedChannelStores) {
    try {
      const candidates = [
        s?.getChannelId?.(),
        s?.getCurrentlySelectedChannelId?.(),
        s?.getLastSelectedChannelId?.(),
        s?.getVoiceChannelId?.(),
      ]
      for (const c of candidates) {
        if (isSnowflake(c)) return c
      }
    } catch {}
  }
  return null
}

function isVoiceOrStageChannel(channelId: string): boolean {
  try {
    const ch = ChannelStore?.getChannel?.(channelId)
    if (ch && (ch.type === 2 || ch.type === 13)) return true
  } catch {}
  try {
    if (RTCConnectionStore?.getChannelId?.() === channelId) return true
  } catch {}
  return false
}

function pickSnowflakeFromObj(obj: any): string | null {
  if (!obj || typeof obj !== 'object') return null
  try {
    const candidates = [
      obj.channelId,
      obj.channel_id,
      obj.channel?.id,
      obj.route?.params?.channelId,
      obj.route?.params?.channel?.id,
    ]
    for (const c of candidates) {
      if (isSnowflake(c)) return c
    }
  } catch {}
  return null
}

function extractChannelIdFromTree(node: any, depth = 0, seen?: Set<any>, budget = { left: 30 }): string | null {
  if (!node || typeof node !== 'object' || depth > 4 || budget.left <= 0) return null
  const visited = seen || new Set<any>()
  if (visited.has(node)) return null
  visited.add(node)
  budget.left--
  try {
    const direct = pickSnowflakeFromObj(node.props) || pickSnowflakeFromObj(node)
    if (direct) return direct
    const children = node.props?.children
    if (Array.isArray(children)) {
      for (const child of children) {
        if (budget.left <= 0) break
        const found = extractChannelIdFromTree(child, depth + 1, visited, budget)
        if (found) return found
      }
    } else if (children && typeof children === 'object') {
      return extractChannelIdFromTree(children, depth + 1, visited, budget)
    }
  } catch {}
  return null
}

function recordRenderedChannel(tree: any, extraArgs: any[]): string | null {
  let cid: string | null = null
  try {
    for (const a of extraArgs) {
      const candidate = Array.isArray(a) ? a[0] : a
      cid = pickSnowflakeFromObj(candidate)
      if (cid) break
    }
    if (!cid) cid = extractChannelIdFromTree(tree)
    if (isSnowflake(cid)) {
      lastRenderedChannelId = cid
      lastRenderedAt = Date.now()
      lastValidChannelId = cid
    }
  } catch {}
  return cid
}

function getActiveChannelId(): string | null {
  const storeCid = readStoreChannelId()
  if (isSnowflake(storeCid) && storeCid !== lastObservedStoreChannelId) {
    lastObservedStoreChannelId = storeCid
    lastSelectAt = Date.now()
    lastValidChannelId = storeCid
  }
  if (
    isSnowflake(lastRenderedChannelId) &&
    (lastRenderedAt > lastSelectAt || (isVoiceOrStageChannel(lastRenderedChannelId) && lastRenderedAt >= lastSelectAt))
  ) {
    return lastRenderedChannelId
  }
  if (
    isSnowflake(lastFluxChannelId) &&
    lastFluxAt > lastSelectAt &&
    (lastFluxChannelId === storeCid || isVoiceOrStageChannel(lastFluxChannelId))
  ) {
    return lastFluxChannelId
  }
  if (isSnowflake(storeCid)) return storeCid
  if (isSnowflake(lastRenderedChannelId)) return lastRenderedChannelId
  if (isSnowflake(lastFluxChannelId)) return lastFluxChannelId
  if (isSnowflake(lastObservedStoreChannelId)) return lastObservedStoreChannelId
  return isSnowflake(lastValidChannelId) ? lastValidChannelId : null
}

function getNoChannelMessage(): string {
  return 'Open a chat channel first'
}

function openChooser(channelId: string | null) {
  const host = getActiveModalHost()
  if (!host) {
    showToast('NOTREADY', 'Video voice menu is still loading. Try again.')
    return
  }
  host.openChooser(channelId)
}

function openErrorModal(msg: string) {
  const host = getActiveModalHost()
  if (!host) {
    showToast('NOTREADY', 'Video voice menu is still loading. Try again.')
    return
  }
  host.openError(msg)
}

function openPreviewModal(fileInfo: any) {
  const host = getActiveModalHost()
  if (!host) {
    showToast('NOTREADY', 'Video voice menu is still loading. Try again.')
    return
  }
  host.openPreview(fileInfo)
}

function canSendVoiceInChannel(channelId: string): boolean {
  if (!ChannelStore || typeof ChannelStore.getChannel !== 'function') return true
  if (!PermissionStore || typeof PermissionStore.can !== 'function') return true

  try {
    const channel = ChannelStore.getChannel(channelId)
    if (!channel) return true
    if (!channel.guild_id) return true // DMs and Group DMs

    const SEND_MESSAGES = 1n << 11n
    const SEND_VOICE_MESSAGES = 1n << 46n
    return Boolean(
      PermissionStore.can(SEND_MESSAGES, channel) &&
      PermissionStore.can(SEND_VOICE_MESSAGES, channel)
    )
  } catch {
    return true
  }
}

function isPermissionError(err: any): boolean {
  let raw = ''
  try { raw = JSON.stringify(err || '') + ' ' + String(err?.message || '') } catch { raw = String(err?.message || err || '') }
  return err?.status === 403 || raw.includes('50013') || raw.toLowerCase().includes('permission')
}

function getVideoPicker() {
  const RN = valenced.react?.ReactNative
  if (!RN) return null
  try {
    const tm = RN.TurboModuleRegistry?.get?.('RNCImageCropPicker')
    if (tm) return tm
  } catch {}
  return RN.NativeModules?.RNCImageCropPicker || null
}

function getDocPicker() {
  const RN = valenced.react?.ReactNative
  if (!RN) return null
  try {
    const tm = RN.TurboModuleRegistry?.get?.('RNDocumentPicker')
    if (tm) return tm
  } catch {}
  return RN.NativeModules?.RNDocumentPicker || RN.NativeModules?.DocumentPicker || null
}

function base64ToUint8Array(b64: string) {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '')
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const lookup = new Uint8Array(256)
  for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i
  const len = clean.length
  let pad = 0
  if (len >= 2 && clean[len - 1] === '=') pad++
  if (len >= 2 && clean[len - 2] === '=') pad++
  const outLen = ((len * 3) >> 2) - pad
  const bytes = new Uint8Array(outLen)
  let p = 0
  for (let j = 0; j < len; j += 4) {
    const n =
      (lookup[clean.charCodeAt(j)] << 18) |
      (lookup[clean.charCodeAt(j + 1)] << 12) |
      (lookup[clean.charCodeAt(j + 2)] << 6) |
      lookup[clean.charCodeAt(j + 3)]
    if (p < outLen) bytes[p++] = (n >> 16) & 255
    if (p < outLen) bytes[p++] = (n >> 8) & 255
    if (p < outLen) bytes[p++] = n & 255
  }
  return bytes
}

function decodeWaveformBars(b64: string, count: number): number[] {
  const raw = base64ToUint8Array(b64)
  if (!raw.length) return Array.from({ length: count }, (_, i) => 0.35 + ((i % 4) * 0.12))
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    const idx = Math.min(raw.length - 1, Math.floor((i / count) * raw.length))
    out.push(Math.max(0.18, Math.min(1, raw[idx] / 255)))
  }
  return out
}

function formatDuration(totalSecs: number): string {
  const s = Math.max(0, Math.floor(totalSecs || 0))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r < 10 ? '0' + r : String(r)}`
}

async function readBytes(path: string): Promise<Uint8Array> {
  const cleanPath = path.startsWith('file://') ? path.slice(7) : path
  const fileUri = path.includes('://') ? path : `file://${path}`
  if (FileModule?.readFile) {
    try {
      const b64 = await FileModule.readFile(cleanPath, 'base64')
      if (typeof b64 === 'string' && b64.length > 0) return base64ToUint8Array(b64)
    } catch {}
  }
  const res = await fetch(fileUri)
  const ab = await res.arrayBuffer()
  return new Uint8Array(ab)
}

async function uploadAndSendVoiceMessage(
  preview: PreviewData,
  channelId: string,
  onProgress?: (pct: number) => void,
) {
  if (!RestAPI?.post) throw new Error('Discord RestAPI not ready')
  if (!preview.fileSize || preview.fileSize <= 0) throw new Error('Converted OGG file is empty')

  const slotRes = await RestAPI.post({
    url: `/channels/${channelId}/attachments`,
    body: { files: [{ filename: 'voice-message.ogg', file_size: preview.fileSize, id: '0' }] },
  })
  const slotBody = slotRes?.body || slotRes
  const slot = slotBody?.attachments?.[0]
  if (!slot?.upload_url || !slot?.upload_filename) throw new Error('Failed to get upload URL')

  let nativeUploadStarted = false
  try {
    const startUploadRes = await callNativeMethod('com.lifawaz.videovoicemessage.startUploadOgg', [preview.path, slot.upload_url])
    const uploadStarted = JSON.parse(String(startUploadRes || '{}'))
    if (uploadStarted.ok && uploadStarted.jobId) {
      nativeUploadStarted = true
      let uploadState: any = { status: 'running', progress: 0 }
      while (uploadState.status === 'running') {
        if (typeof uploadState.progress === 'number' && onProgress) {
          onProgress(uploadState.progress)
        }
        await sleep(150)
        const pollUploadRes = await callNativeMethod('com.lifawaz.videovoicemessage.pollUploadOgg', [uploadStarted.jobId])
        uploadState = JSON.parse(String(pollUploadRes || '{}'))
      }
      if (uploadState.status !== 'done' || !uploadState.ok) {
        throw new Error(uploadState.error || 'Native OGG upload failed')
      }
      if (onProgress) onProgress(100)
    }
  } catch (err) {
    if (nativeUploadStarted) throw err
  }

  if (!nativeUploadStarted) {
    const bytes = await readBytes(preview.path)
    if (!bytes.length) throw new Error('Converted OGG file is empty')
    const putRes = await fetch(slot.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/ogg' },
      body: bytes as any,
    })
    if (!putRes.ok) throw new Error(`Upload failed (${putRes.status})`)
    if (onProgress) onProgress(100)
  }

  const msgBody: any = {
    content: '',
    channel_id: channelId,
    type: 0,
    tts: false,
    flags: 8192,
    attachments: [
      {
        id: '0',
        filename: 'voice-message.ogg',
        uploaded_filename: slot.upload_filename,
        duration_secs: preview.durationSecs || 5,
        waveform: preview.waveform || 'AEtWPyUaGA4OEAcA',
      },
    ],
  }

  const pendingReply = PendingReplyStore?.getPendingReply?.(channelId)
  if (pendingReply?.message?.id) {
    msgBody.message_reference = {
      channel_id: pendingReply.channel?.id || channelId,
      message_id: pendingReply.message.id,
    }
    msgBody.allowed_mentions = {
      parse: ['users', 'roles', 'everyone'],
      replied_user: pendingReply.shouldMention !== false,
    }
  }

  await RestAPI.post({
    url: `/channels/${channelId}/messages`,
    body: msgBody,
  })

  if (pendingReply) {
    try {
      FluxDispatcher?.dispatch?.({ type: 'DELETE_PENDING_REPLY', channelId })
    } catch {}
  }
}

function renderCameraIcon(React: any, View: any, color: string) {
  return React.createElement(
    View,
    { style: { width: 20, height: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' } },
    React.createElement(View, {
      style: { width: 13, height: 10, borderRadius: 2.5, backgroundColor: color },
    }),
    React.createElement(View, {
      style: {
        width: 0,
        height: 0,
        marginLeft: 1.5,
        borderTopWidth: 3.5,
        borderBottomWidth: 3.5,
        borderRightWidth: 5,
        borderTopColor: 'transparent',
        borderBottomColor: 'transparent',
        borderRightColor: color,
      },
    }),
  )
}

function renderMicIcon(React: any, View: any, color: string) {
  return React.createElement(
    View,
    { style: { width: 20, height: 18, alignItems: 'center', justifyContent: 'center' } },
    React.createElement(View, {
      style: { width: 7, height: 10, borderRadius: 3.5, backgroundColor: color },
    }),
    React.createElement(View, {
      style: {
        width: 13,
        height: 7,
        marginTop: -5,
        borderBottomLeftRadius: 7,
        borderBottomRightRadius: 7,
        borderWidth: 1.6,
        borderTopWidth: 0,
        borderColor: color,
      },
    }),
    React.createElement(View, { style: { width: 1.8, height: 2.5, backgroundColor: color } }),
    React.createElement(View, { style: { width: 8, height: 1.8, borderRadius: 1, backgroundColor: color } }),
  )
}

function renderXIcon(React: any, View: any, color: string) {
  return React.createElement(
    View,
    { style: { width: 14, height: 14, alignItems: 'center', justifyContent: 'center' } },
    React.createElement(View, {
      style: {
        position: 'absolute',
        width: 14,
        height: 2,
        borderRadius: 1,
        backgroundColor: color,
        transform: [{ rotate: '45deg' }],
      },
    }),
    React.createElement(View, {
      style: {
        position: 'absolute',
        width: 14,
        height: 2,
        borderRadius: 1,
        backgroundColor: color,
        transform: [{ rotate: '-45deg' }],
      },
    }),
  )
}

function renderPlayIcon(React: any, View: any, color: string) {
  return React.createElement(View, {
    style: {
      width: 0,
      height: 0,
      marginLeft: 2,
      borderTopWidth: 6,
      borderBottomWidth: 6,
      borderLeftWidth: 10,
      borderTopColor: 'transparent',
      borderBottomColor: 'transparent',
      borderLeftColor: color,
    },
  })
}

function renderPauseIcon(React: any, View: any, color: string) {
  return React.createElement(
    View,
    { style: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 3 } },
    React.createElement(View, { style: { width: 3, height: 12, borderRadius: 1.5, backgroundColor: color } }),
    React.createElement(View, { style: { width: 3, height: 12, borderRadius: 1.5, backgroundColor: color } }),
  )
}

function renderSendIcon(React: any, View: any, color: string) {
  return React.createElement(View, {
    style: {
      width: 10,
      height: 10,
      marginRight: 3,
      borderTopWidth: 2.5,
      borderRightWidth: 2.5,
      borderColor: color,
      transform: [{ rotate: '45deg' }],
    },
  })
}

const emptyConvertingState: ConvertingState = {
  visible: false,
  name: '',
  durationText: '',
  isAudio: false,
  progress: 0,
  statusText: 'Converting to voice message... 0%',
  jobId: null,
}

function VoiceVmOverlay() {
  const React = valenced.react.React
  const RN = valenced.react.ReactNative
  const { Modal, View, Text, Pressable } = RN

  const [chooserVisible, setChooserVisible] = React.useState(false)
  const [convertingState, setConvertingState] = React.useState(emptyConvertingState as ConvertingState)
  const [targetChannelId, setTargetChannelId] = React.useState('')
  const [previewData, setPreviewData] = React.useState(null as PreviewData | null)
  const [isPlaying, setIsPlaying] = React.useState(false)
  const [currentPosMs, setCurrentPosMs] = React.useState(0)
  const [waveformWidth, setWaveformWidth] = React.useState(160)
  const [errorMsg, setErrorMsg] = React.useState('')

  const cancelRequestedRef = React.useRef(false)
  const activeJobIdRef = React.useRef(null as string | null)

  const setChooserOpen = (visible: boolean) => {
    chooserModalOpen = visible
    setChooserVisible(visible)
  }
  const setConverting = (next: ConvertingState) => {
    convertingModalOpen = next.visible
    setConvertingState(next)
  }
  const setPreviewOpen = (data: PreviewData | null) => {
    previewModalOpen = !!data
    setPreviewData(data)
  }
  const setErrorOpen = (msg: string) => {
    errorModalOpen = !!msg
    setErrorMsg(msg)
  }

  const pausedPosMsRef = React.useRef(0)
  const wasPlayingRef = React.useRef(false)
  const pollRef = React.useRef(null as any)

  const clearPoll = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  React.useEffect(() => {
    const host: ModalHostApi = {
      openChooser: (cid: string | null) => {
        if (isSending || chooserModalOpen || convertingModalOpen || previewModalOpen || errorModalOpen) return
        const activeChannelId = getActiveChannelId()
        const chId = isSnowflake(cid)
          ? cid
          : (isSnowflake(activeChannelId) ? activeChannelId : '')
        if (isSnowflake(chId)) lastValidChannelId = chId
        if (!isSnowflake(chId)) {
          showToast('NOCHANNEL', getNoChannelMessage())
          return
        }
        if (!canSendVoiceInChannel(chId)) {
          host.openError("You don't have permission to send voice messages in this channel.")
          return
        }
        if (isSending) {
          showToast('BUSY', 'Already converting...')
          return
        }
        setTargetChannelId(chId)
        setChooserOpen(true)
      },
      openError: (msg: string) => {
        if (chooserModalOpen || convertingModalOpen || previewModalOpen || errorModalOpen) return
        setErrorOpen(String(msg || ''))
      },
      openPreview: (fileInfo: any) => {
        setPreviewOpen(fileInfo)
      },
    }
    const existingIdx = mountedModalHosts.indexOf(host)
    if (existingIdx >= 0) mountedModalHosts.splice(existingIdx, 1)
    mountedModalHosts.push(host)
    return () => {
      const idx = mountedModalHosts.indexOf(host)
      if (idx >= 0) mountedModalHosts.splice(idx, 1)
      clearPoll()
    }
  }, [])

  React.useEffect(() => {
    clearPoll()
    if (!isPlaying || !previewData) return
    wasPlayingRef.current = true
    pollRef.current = setInterval(async () => {
      try {
        const raw = await callNativeMethod('com.lifawaz.videovoicemessage.getPreviewState', [])
        const st = JSON.parse(String(raw || '{}'))
        if (st.playing) {
          const pos = Number(st.positionMs) || 0
          if (!(pos === 0 && pausedPosMsRef.current > 300)) {
            pausedPosMsRef.current = pos
            setCurrentPosMs(pos)
          }
        } else if (wasPlayingRef.current) {
          wasPlayingRef.current = false
          pausedPosMsRef.current = 0
          setCurrentPosMs(0)
          setIsPlaying(false)
        }
      } catch {}
    }, 150)
    return () => clearPoll()
  }, [isPlaying, previewData])

  const resetAll = async () => {
    clearPoll()
    wasPlayingRef.current = false
    pausedPosMsRef.current = 0
    setIsPlaying(false)
    setCurrentPosMs(0)
    setPreviewOpen(null)
    setChooserOpen(false)
    setConverting(emptyConvertingState)
    try {
      await callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', [])
    } catch {}
  }

  const cancelConversion = async () => {
    cancelRequestedRef.current = true
    const jobId = activeJobIdRef.current
    activeJobIdRef.current = null
    setConverting(emptyConvertingState)
    if (jobId) {
      try {
        await callNativeMethod('com.lifawaz.videovoicemessage.cancelConvertToOgg', [jobId])
      } catch {}
    }
  }

  const handlePickedPath = async (
    rawPath: string,
    displayName: string,
    chId: string,
    durationText: string,
    isAudio: boolean,
  ) => {
    if (!rawPath || isSending) return
    isSending = true
    cancelRequestedRef.current = false
    activeJobIdRef.current = null

    const safeName = displayName || rawPath.split('/').pop() || 'voice-message.ogg'
    setConverting({
      visible: true,
      name: safeName,
      durationText,
      isAudio,
      progress: 0,
      statusText: 'Converting to voice message... 0%',
      jobId: null,
    })

    try {
      const startRes = await callNativeMethod('com.lifawaz.videovoicemessage.startConvertToOgg', [rawPath])
      const started = JSON.parse(String(startRes || '{}'))
      if (!started.ok || !started.jobId) throw new Error(started.error || 'Native OGG conversion could not start')

      activeJobIdRef.current = started.jobId
      if (cancelRequestedRef.current) {
        await callNativeMethod('com.lifawaz.videovoicemessage.cancelConvertToOgg', [started.jobId]).catch(() => {})
        return
      }

      const convertDeadline = Date.now() + 5 * 60 * 1000
      let parsed: any = { status: 'running', progress: 0 }
      while (parsed.status === 'running') {
        if (cancelRequestedRef.current) return
        if (Date.now() >= convertDeadline) throw new Error('Video conversion timed out after 5 minutes')
        const pct = Math.max(0, Math.min(99, Number(parsed.progress) || 0))
        setConverting({
          visible: true,
          name: safeName,
          durationText,
          isAudio,
          progress: pct,
          statusText: `Converting to voice message... ${pct}%`,
          jobId: started.jobId,
        })
        await sleep(150)
        if (cancelRequestedRef.current) return
        const pollRes = await callNativeMethod('com.lifawaz.videovoicemessage.pollConvertToOgg', [started.jobId])
        parsed = JSON.parse(String(pollRes || '{}'))
      }

      if (cancelRequestedRef.current || parsed.status === 'cancelled') return
      if (parsed.status !== 'done' || !parsed.ok || !parsed.path) {
        throw new Error(parsed.error || 'Native OGG conversion failed')
      }

      activeJobIdRef.current = null
      const nextPreview: PreviewData = {
        path: parsed.path,
        name: safeName,
        durationSecs: parsed.durationSecs || 5,
        waveform: parsed.waveform || 'AEtWPyUaGA4OEAcA',
        fileSize: Number(parsed.fileSize) || 0,
        channelId: chId,
      }

      if (getSettings(activeStorage).confirmSend === false) {
        const freshChannelId = getActiveChannelId()
        const sendChannelId = isSnowflake(freshChannelId) ? freshChannelId : chId
        if (!isSnowflake(sendChannelId)) {
          setConverting(emptyConvertingState)
          showToast('NOCHANNEL', getNoChannelMessage())
          return
        }
        nextPreview.channelId = sendChannelId
        setConverting({
          visible: true,
          name: safeName,
          durationText: formatDuration(nextPreview.durationSecs),
          isAudio,
          progress: 0,
          statusText: 'Uploading voice message... 0%',
          jobId: null,
        })
        await uploadAndSendVoiceMessage(nextPreview, sendChannelId, (upPct) => {
          setConverting({
            visible: true,
            name: safeName,
            durationText: formatDuration(nextPreview.durationSecs),
            isAudio,
            progress: upPct,
            statusText: `Uploading voice message... ${upPct}%`,
            jobId: null,
          })
        })
        setConverting(emptyConvertingState)
        showToast('SENT', 'Voice message sent!')
      } else {
        setConverting(emptyConvertingState)
        pausedPosMsRef.current = 0
        wasPlayingRef.current = false
        setCurrentPosMs(0)
        setIsPlaying(false)
        openPreviewModal(nextPreview)
      }
    } catch (err: any) {
      setConverting(emptyConvertingState)
      if (cancelRequestedRef.current) return
      if (isPermissionError(err)) {
        openErrorModal("You don't have permission to send voice messages in this channel.")
      } else {
        showToast('ERR', String(err?.message || 'Conversion failed'))
      }
    } finally {
      activeJobIdRef.current = null
      isSending = false
    }
  }

  const pickVideo = async () => {
    const chId = isSnowflake(targetChannelId) ? targetChannelId : getActiveChannelId()
    if (!isSnowflake(chId)) {
      showToast('NOCHANNEL', getNoChannelMessage())
      setChooserOpen(false)
      return
    }
    setChooserOpen(false)
    const picker = getVideoPicker()
    if (!picker?.openPicker) {
      showToast('NOPICKER', 'Video picker not available')
      return
    }
    try {
      const media = await picker.openPicker({ mediaType: 'video', multiple: false })
      if (!media?.path) return
      const name = media.filename || String(media.path).split('/').pop() || 'video.mp4'
      const rawDur = Number(media.duration) || 0
      const durSecs = rawDur > 1000 ? rawDur / 1000 : rawDur
      const durText = durSecs > 0 ? formatDuration(durSecs) : ''
      await handlePickedPath(media.path, name, chId, durText, false)
    } catch (err: any) {
      if (err?.code !== 'E_PICKER_CANCELLED') {
        showToast('ERR', String(err?.message || 'Could not pick video'))
      }
    }
  }

  const pickAudio = async () => {
    const chId = isSnowflake(targetChannelId) ? targetChannelId : getActiveChannelId()
    if (!isSnowflake(chId)) {
      showToast('NOCHANNEL', getNoChannelMessage())
      setChooserOpen(false)
      return
    }
    setChooserOpen(false)
    const docPicker = getDocPicker()
    if (!docPicker) {
      showToast('NODOC', 'File picker not available')
      return
    }
    try {
      const fn = docPicker.pickSingle || docPicker.pick
      const res = await fn.call(docPicker, {
        type: ['audio/*', 'video/*'],
        allowMultiSelection: false,
        copyTo: 'cachesDirectory',
      })
      const item = Array.isArray(res) ? res[0] : res
      const path = item?.fileCopyUri || item?.uri
      if (!path) return
      const name = item?.name || String(path).split('/').pop() || 'audio'
      await handlePickedPath(path, name, chId, '', true)
    } catch (err: any) {
      const msg = String(err?.message || err?.code || '')
      if (!msg.toLowerCase().includes('cancel')) {
        showToast('ERR', msg || 'Could not pick audio')
      }
    }
  }

  const togglePlayPause = async () => {
    if (!previewData) return
    if (isPlaying) {
      clearPoll()
      wasPlayingRef.current = false
      pausedPosMsRef.current = currentPosMs
      setIsPlaying(false)
      try {
        await callNativeMethod('com.lifawaz.videovoicemessage.pausePreview', [])
      } catch {}
    } else {
      try {
        await callNativeMethod('com.lifawaz.videovoicemessage.playPreview', [previewData.path])
        setIsPlaying(true)
      } catch {}
    }
  }

  const handleSeek = async (e: any) => {
    if (!previewData || waveformWidth <= 0) return
    const locX = Number(e?.nativeEvent?.locationX)
    if (Number.isNaN(locX)) return
    const ratio = Math.max(0, Math.min(1, locX / waveformWidth))
    const targetMs = Math.floor(ratio * (previewData.durationSecs * 1000))
    pausedPosMsRef.current = targetMs
    setCurrentPosMs(targetMs)
    try {
      await callNativeMethod('com.lifawaz.videovoicemessage.seekPreview', [String(targetMs)])
    } catch {}
  }

  const handleSend = async () => {
    if (!previewData || isSending) return
    const snap = previewData
    isSending = true
    try {
      const chId = isSnowflake(snap.channelId) ? snap.channelId : getActiveChannelId()
      if (!isSnowflake(chId)) {
        showToast('NOCHANNEL', getNoChannelMessage())
        return
      }
      snap.channelId = chId
      if (!canSendVoiceInChannel(chId)) {
        openErrorModal("You don't have permission to send voice messages in this channel.")
        return
      }
      await resetAll()
      await uploadAndSendVoiceMessage(snap, chId)
      showToast('SENT', 'Voice message sent!')
    } catch (err: any) {
      if (isPermissionError(err)) {
        openErrorModal("You don't have permission to send voice messages in this channel.")
      } else {
        showToast('ERR', String(err?.message || 'Failed to send voice message'))
      }
    } finally {
      isSending = false
    }
  }

  const bars = previewData ? decodeWaveformBars(previewData.waveform, 28) : []
  const totalMs = (previewData?.durationSecs || 1) * 1000
  const progress = Math.max(0, Math.min(1, currentPosMs / totalMs))
  const litCount = currentPosMs > 0 || isPlaying ? Math.floor(progress * bars.length) : 0
  const displayTime = formatDuration(
    currentPosMs > 0 || isPlaying ? Math.floor(currentPosMs / 1000) : (previewData?.durationSecs || 0),
  )

  if (!errorMsg && !chooserVisible && !convertingState.visible && !previewData) {
    return null
  }

  return React.createElement(
    View,
    { style: { width: 0, height: 0 } },
    errorMsg ? React.createElement(
      Modal,
      { visible: true, transparent: true, animationType: 'none', onRequestClose: () => setErrorOpen('') },
      React.createElement(
        Pressable,
        {
          onPress: () => setErrorOpen(''),
          style: {
            flex: 1,
            backgroundColor: 'rgba(0, 0, 0, 0.58)',
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: 24,
          },
        },
        React.createElement(
          Pressable,
          {
            onPress: () => {},
            style: {
              width: '100%',
              maxWidth: 300,
              borderRadius: 20,
              padding: 16,
              backgroundColor: 'rgba(15, 17, 23, 0.96)',
              borderColor: 'rgba(255, 255, 255, 0.14)',
              borderWidth: 1,
            },
          },
          React.createElement(Text, { style: { color: '#ffffff', fontSize: 16, fontWeight: '700', textAlign: 'center' } }, 'Error'),
          React.createElement(Text, { style: { color: '#b5bac1', fontSize: 13, textAlign: 'center', marginTop: 6, marginBottom: 14 } }, errorMsg),
          React.createElement(
            Pressable,
            {
              onPress: () => setErrorOpen(''),
              style: { height: 40, borderRadius: 12, backgroundColor: '#5865F2', alignItems: 'center', justifyContent: 'center' },
            },
            React.createElement(Text, { style: { color: '#ffffff', fontSize: 14, fontWeight: '700' } }, 'OK'),
          ),
        ),
      ),
    ) : null,
    chooserVisible ? React.createElement(
      Modal,
      { visible: true, transparent: true, animationType: 'none', onRequestClose: () => setChooserOpen(false) },
      React.createElement(
        Pressable,
        {
          onPress: () => setChooserOpen(false),
          style: {
            flex: 1,
            backgroundColor: 'rgba(0, 0, 0, 0.58)',
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: 24,
          },
        },
        React.createElement(
          Pressable,
          {
            onPress: () => {},
            style: {
              width: '100%',
              maxWidth: 300,
              borderRadius: 20,
              padding: 16,
              backgroundColor: 'rgba(15, 17, 23, 0.95)',
              borderWidth: 1,
              borderColor: 'rgba(255, 255, 255, 0.14)',
            },
          },
          React.createElement(
            Text,
            { style: { color: '#ffffff', fontSize: 16, fontWeight: '700', textAlign: 'center' } },
            'Send Voice Message',
          ),
          React.createElement(
            Text,
            { style: { color: '#949ba4', fontSize: 12, textAlign: 'center', marginTop: 2, marginBottom: 14 } },
            'Choose a file to convert',
          ),
          React.createElement(
            Pressable,
            {
              onPress: pickVideo,
              style: {
                height: 44,
                borderRadius: 14,
                paddingHorizontal: 14,
                marginBottom: 8,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                borderWidth: 1,
                borderColor: 'rgba(255, 255, 255, 0.12)',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
              },
            },
            React.createElement(
              View,
              { style: { flexDirection: 'row', alignItems: 'center', gap: 10 } },
              renderCameraIcon(React, View, '#ffffff'),
              React.createElement(Text, { style: { color: '#ffffff', fontSize: 14, fontWeight: '600' } }, 'Video (Gallery)'),
            ),
            React.createElement(Text, { style: { color: '#72767d', fontSize: 16 } }, '›'),
          ),
          React.createElement(
            Pressable,
            {
              onPress: pickAudio,
              style: {
                height: 44,
                borderRadius: 14,
                paddingHorizontal: 14,
                marginBottom: 8,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                borderWidth: 1,
                borderColor: 'rgba(255, 255, 255, 0.12)',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
              },
            },
            React.createElement(
              View,
              { style: { flexDirection: 'row', alignItems: 'center', gap: 10 } },
              renderMicIcon(React, View, '#ffffff'),
              React.createElement(Text, { style: { color: '#ffffff', fontSize: 14, fontWeight: '600' } }, 'Audio / Voice File'),
            ),
            React.createElement(Text, { style: { color: '#72767d', fontSize: 16 } }, '›'),
          ),
          React.createElement(
            Pressable,
            { onPress: () => setChooserOpen(false), style: { paddingVertical: 6, alignItems: 'center' } },
            React.createElement(Text, { style: { color: '#949ba4', fontSize: 13, fontWeight: '600' } }, 'Cancel'),
          ),
        ),
      ),
    ) : null,
    convertingState.visible ? React.createElement(
      Modal,
      { visible: true, transparent: true, animationType: 'none', onRequestClose: cancelConversion },
      React.createElement(
        View,
        {
          style: {
            flex: 1,
            backgroundColor: 'rgba(0, 0, 0, 0.62)',
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: 24,
          },
        },
        React.createElement(
          View,
          {
            style: {
              width: '100%',
              maxWidth: 310,
              borderRadius: 22,
              padding: 18,
              backgroundColor: 'rgba(15, 17, 23, 0.94)',
              borderWidth: 1,
              borderColor: 'rgba(255, 255, 255, 0.14)',
            },
          },
          React.createElement(
            Text,
            { style: { color: '#ffffff', fontSize: 17, fontWeight: '700', textAlign: 'center', marginBottom: 14 } },
            'Preparing Voice Message',
          ),
          React.createElement(
            View,
            {
              style: {
                borderRadius: 14,
                paddingHorizontal: 12,
                paddingVertical: 10,
                marginBottom: 16,
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                borderWidth: 1,
                borderColor: 'rgba(255, 255, 255, 0.10)',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              },
            },
            React.createElement(
              View,
              { style: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 } },
              convertingState.isAudio
                ? renderMicIcon(React, View, '#b5bac1')
                : renderCameraIcon(React, View, '#b5bac1'),
              React.createElement(
                Text,
                { numberOfLines: 1, style: { flex: 1, color: '#f2f3f5', fontSize: 13, fontWeight: '600' } },
                convertingState.name,
              ),
            ),
            convertingState.durationText
              ? React.createElement(
                  Text,
                  { style: { color: '#949ba4', fontSize: 12, fontWeight: '600' } },
                  convertingState.durationText,
                )
              : null,
          ),
          React.createElement(
            View,
            {
              style: {
                height: 6,
                borderRadius: 3,
                backgroundColor: 'rgba(255, 255, 255, 0.12)',
                overflow: 'hidden',
                marginBottom: 10,
              },
            },
            React.createElement(View, {
              style: {
                height: 6,
                borderRadius: 3,
                backgroundColor: '#5865F2',
                width: `${Math.max(4, Math.min(100, convertingState.progress))}%`,
              },
            }),
          ),
          React.createElement(
            Text,
            { style: { color: '#f2f3f5', fontSize: 13, fontWeight: '600', textAlign: 'center' } },
            convertingState.statusText,
          ),
          React.createElement(
            Text,
            { style: { color: '#949ba4', fontSize: 11, textAlign: 'center', marginTop: 3, marginBottom: 16 } },
            'Stay on this screen until ready',
          ),
          React.createElement(
            Pressable,
            {
              onPress: cancelConversion,
              style: {
                height: 42,
                borderRadius: 14,
                backgroundColor: 'rgba(255, 255, 255, 0.10)',
                borderWidth: 1,
                borderColor: 'rgba(255, 255, 255, 0.12)',
                alignItems: 'center',
                justifyContent: 'center',
              },
            },
            React.createElement(Text, { style: { color: '#ffffff', fontSize: 14, fontWeight: '600' } }, 'Cancel'),
          ),
        ),
      ),
    ) : null,
    previewData ? React.createElement(
      Modal,
      { visible: true, transparent: true, animationType: 'none', onRequestClose: resetAll },
      React.createElement(
        View,
        {
          style: {
            flex: 1,
            justifyContent: 'flex-end',
            backgroundColor: 'rgba(0, 0, 0, 0.35)',
            paddingHorizontal: 12,
            paddingBottom: 16,
          },
        },
        previewData
          ? React.createElement(
              View,
              {
                style: {
                  borderRadius: 24,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  backgroundColor: 'rgba(15, 17, 23, 0.96)',
                  borderWidth: 1,
                  borderColor: 'rgba(255, 255, 255, 0.16)',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                },
              },
              React.createElement(
                Pressable,
                {
                  onPress: resetAll,
                  style: {
                    width: 36,
                    height: 36,
                    borderRadius: 18,
                    backgroundColor: 'rgba(255, 255, 255, 0.12)',
                    borderWidth: 1,
                    borderColor: 'rgba(255, 255, 255, 0.24)',
                    alignItems: 'center',
                    justifyContent: 'center',
                  },
                },
                renderXIcon(React, View, '#ffffff'),
              ),
              React.createElement(
                Pressable,
                {
                  onPress: togglePlayPause,
                  style: {
                    width: 36,
                    height: 36,
                    borderRadius: 18,
                    backgroundColor: 'rgba(255, 255, 255, 0.12)',
                    borderWidth: 1,
                    borderColor: 'rgba(255, 255, 255, 0.24)',
                    alignItems: 'center',
                    justifyContent: 'center',
                  },
                },
                isPlaying ? renderPauseIcon(React, View, '#ffffff') : renderPlayIcon(React, View, '#ffffff'),
              ),
              React.createElement(
                View,
                { style: { flex: 1, justifyContent: 'center' } },
                React.createElement(
                  Text,
                  { numberOfLines: 1, style: { color: '#949ba4', fontSize: 11, marginBottom: 2 } },
                  previewData.name,
                ),
                React.createElement(
                  View,
                  { style: { flexDirection: 'row', alignItems: 'center', gap: 8 } },
                  React.createElement(
                    Text,
                    { style: { color: '#ffffff', fontSize: 13, fontWeight: '700', minWidth: 34 } },
                    displayTime,
                  ),
                  React.createElement(
                    Pressable,
                    {
                      onPress: handleSeek,
                      onLayout: (ev: any) => {
                        const w = ev?.nativeEvent?.layout?.width
                        if (w > 0) setWaveformWidth(w)
                      },
                      style: {
                        flex: 1,
                        height: 22,
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      },
                    },
                    ...bars.map((amp, i) =>
                      React.createElement(View, {
                        key: `wf-${i}`,
                        style: {
                          width: 2.5,
                          height: Math.max(4, Math.round(amp * 18)),
                          borderRadius: 1.5,
                          backgroundColor: i < litCount ? '#7289da' : 'rgba(255, 255, 255, 0.30)',
                        },
                      }),
                    ),
                  ),
                ),
              ),
              React.createElement(
                Pressable,
                {
                  onPress: handleSend,
                  style: {
                    width: 38,
                    height: 38,
                    borderRadius: 12,
                    backgroundColor: '#5865F2',
                    alignItems: 'center',
                    justifyContent: 'center',
                  },
                },
                renderSendIcon(React, View, '#ffffff'),
              ),
            )
          : null,
      ),
    ) : null,
  )
}

function hasOpenVideoModal(): boolean {
  return chooserModalOpen || convertingModalOpen || previewModalOpen || errorModalOpen
}

function VideoVoiceChatButton(props: { storage: any; channelId?: string | null }) {
  const React = valenced.react.React
  const RN = valenced.react.ReactNative
  const Pressable = RN.Pressable || RN.TouchableOpacity
  const { Text } = RN
  const storage = props?.storage || activeStorage
  const directCid = isSnowflake(props?.channelId) ? props.channelId : null

  if (!getSettings(storage).showChatButton || !Pressable || !Text) return null

  const iconEl = VideoIconComp
    ? React.createElement(VideoIconComp, {
        size: 'md',
        color: 'interactive-normal',
        style: { width: 22, height: 22, tintColor: '#b5bac1' },
      })
    : React.createElement(Text, { style: { fontSize: 18, color: '#b5bac1', fontWeight: '700' } }, '▶')

  return React.createElement(
    Pressable,
    {
      hitSlop: { top: 8, bottom: 8, left: 6, right: 6 },
      accessibilityLabel: 'Send Video Voice Message',
      IconComponent: VideoIconComp || undefined,
      onPress: () => {
        if (pendingOpenTimer) {
          clearTimeout(pendingOpenTimer)
          pendingOpenTimer = null
        }
        pendingOpenTimer = setTimeout(() => {
          pendingOpenTimer = null
          if (isSending || hasOpenVideoModal()) return
          openChooser(directCid || getActiveChannelId())
        }, 260)
      },
      style: {
        width: 34,
        height: 34,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 2,
        backgroundColor: 'transparent',
      },
    },
    iconEl,
  )
}
;(VideoVoiceChatButton as any).displayName = 'SendVideoVoiceMessageButton'

function buildChatButtonElement(React: any, _RN: any, storage: any, channelId?: string | null) {
  if (!getSettings(storage).showChatButton) return null
  return React.createElement(VideoVoiceChatButton, { key: 'lifawaz-videovm-btn', storage, channelId: channelId || null })
}

function hasButtonInChildren(children: any): boolean {
  if (!children) return false
  if (Array.isArray(children)) {
    return children.some((c: any) => c?.key === 'lifawaz-videovm-btn' || hasButtonInChildren(c?.props?.children))
  }
  return children?.key === 'lifawaz-videovm-btn'
}

function wrapWithChatButton(tree: any, React: any, RN: any, storage: any, includeOverlayFallback: boolean, channelId?: string | null) {
  try {
    const btn = buildChatButtonElement(React, RN, storage, channelId)
    if (!btn && !includeOverlayFallback) return tree

    if (tree && typeof tree === 'object' && tree.props && 'children' in tree.props) {
      if (hasButtonInChildren(tree.props.children)) return tree
      const existing = Array.isArray(tree.props.children)
        ? tree.props.children
        : (tree.props.children != null ? [tree.props.children] : [])
      if (btn) {
        return React.cloneElement(tree, undefined, btn, ...existing)
      }
      return tree
    }

    if (tree?.key === 'lifawaz-videovm-wrap') return tree
    const { View } = RN
    if (!View || !btn) return tree
    return React.createElement(
      View,
      { key: 'lifawaz-videovm-wrap', style: { flexDirection: 'row', alignItems: 'center' } },
      btn,
      tree || null,
    )
  } catch {}
  return tree
}

const VOICE_VM_CMD_ID = 'lifawaz-videovm-videovoicemessage'

function createBuiltInCommand(jsonStorage: any) {
  return {
    id: VOICE_VM_CMD_ID,
    applicationId: '-1',
    type: 1,
    inputType: 0,
    name: 'videovoicemessage',
    displayName: 'videovoicemessage',
    untranslatedName: 'videovoicemessage',
    description: 'Convert a video or audio file to OGG/Opus and send as a real voice message',
    displayDescription: 'Convert a video or audio file to OGG/Opus and send as a real voice message',
    untranslatedDescription: 'Convert a video or audio file to OGG/Opus and send as a real voice message',
    options: [],
    execute: (_args: any, ctx: any) => {
      if (!getSettings(jsonStorage || activeStorage).enableCommand) {
        showToast('CMDOFF', '/videovoicemessage is disabled in settings')
        return
      }
      const freshChannelId = isSnowflake(ctx?.channel?.id) ? ctx.channel.id : getActiveChannelId()
      if (!isSnowflake(freshChannelId)) {
        showToast('NOCHANNEL', getNoChannelMessage())
        return
      }
      const host = getActiveModalHost()
      if (!host) {
        showToast('NOTREADY', 'Video voice menu is still loading. Try again.')
        return
      }
      host.openChooser(freshChannelId)
    },
  }
}

function syncBuiltInCommandRegistration(jsonStorage: any) {
  if (!Array.isArray(builtInCommandsRef)) return
  const enabled = getSettings(jsonStorage || activeStorage).enableCommand !== false
  const idx = builtInCommandsRef.findIndex(c => c?.id === VOICE_VM_CMD_ID)
  if (enabled) {
    if (idx < 0) {
      builtInCommandsRef.push(createBuiltInCommand(jsonStorage || activeStorage))
    }
    if (!registeredCommandIds.includes(VOICE_VM_CMD_ID)) registeredCommandIds.push(VOICE_VM_CMD_ID)
  } else {
    if (idx >= 0) {
      builtInCommandsRef.splice(idx, 1)
    }
  }
}

function registerBuiltInCommands(cmds: any[], jsonStorage: any) {
  if (!Array.isArray(cmds)) return
  builtInCommandsRef = cmds
  syncBuiltInCommandRegistration(jsonStorage)
}

function renderSlashBadgeIcon(React: any, View: any, color: string) {
  return React.createElement(
    View,
    {
      style: {
        width: 20,
        height: 20,
        borderRadius: 6,
        borderWidth: 1.5,
        borderColor: color,
        alignItems: 'center',
        justifyContent: 'center',
      },
    },
    React.createElement(View, {
      style: {
        width: 2,
        height: 11,
        borderRadius: 1,
        backgroundColor: color,
        transform: [{ rotate: '22deg' }],
      },
    }),
  )
}

function renderWaveformPlayBadgeIcon(React: any, View: any, color: string) {
  return React.createElement(
    View,
    { style: { width: 22, height: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 2 } },
    React.createElement(View, { style: { width: 2, height: 6, borderRadius: 1, backgroundColor: color } }),
    React.createElement(View, { style: { width: 2, height: 12, borderRadius: 1, backgroundColor: color } }),
    React.createElement(View, { style: { width: 2, height: 9, borderRadius: 1, backgroundColor: color } }),
    React.createElement(View, { style: { width: 2, height: 14, borderRadius: 1, backgroundColor: color } }),
    React.createElement(View, {
      style: {
        width: 0,
        height: 0,
        marginLeft: 1,
        borderTopWidth: 4,
        borderBottomWidth: 4,
        borderLeftWidth: 6,
        borderTopColor: 'transparent',
        borderBottomColor: 'transparent',
        borderLeftColor: color,
      },
    }),
  )
}

function renderGlassBadge(React: any, View: any, iconEl: any) {
  return React.createElement(
    View,
    {
      style: {
        width: 38,
        height: 38,
        borderRadius: 12,
        backgroundColor: 'rgba(255, 255, 255, 0.11)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.28)',
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 12,
      },
    },
    iconEl,
  )
}

function SettingsComponent(props: any) {
  const React = valenced.react.React
  const RN = valenced.react.ReactNative
  const { View, Text, Switch } = RN
  const PageComp = valenced.components.Page
  const storage = props?.jsonStorage || props?.api?.jsonStorage || activeStorage
  const state = storage?.use
    ? Object.assign({}, DefaultSettings, storage.use(), runtimeSettingsOverride)
    : getSettings(storage)
  const setFlag = (key: string, val: boolean) => {
    runtimeSettingsOverride[key] = !!val
    try { storage?.set?.({ [key]: !!val }) } catch {}
    if (key === 'enableCommand') {
      syncBuiltInCommandRegistration(storage)
    }
  }

  const renderRow = (
    iconEl: any,
    title: string,
    subtitle: string,
    value: boolean,
    onChange: (v: boolean) => void,
    isLast: boolean,
  ) =>
    React.createElement(
      View,
      {
        style: {
          paddingHorizontal: 14,
          paddingVertical: 14,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          borderBottomWidth: isLast ? 0 : 1,
          borderBottomColor: 'rgba(255, 255, 255, 0.08)',
        },
      },
      React.createElement(
        View,
        { style: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingRight: 12 } },
        renderGlassBadge(React, View, iconEl),
        React.createElement(
          View,
          { style: { flex: 1 } },
          React.createElement(Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '700' } }, title),
          React.createElement(
            Text,
            { style: { color: '#949ba4', fontSize: 12, marginTop: 2, lineHeight: 16 } },
            subtitle,
          ),
        ),
      ),
      React.createElement(Switch, {
        value,
        onValueChange: onChange,
        trackColor: { false: 'rgba(255, 255, 255, 0.16)', true: '#5865F2' },
        thumbColor: '#ffffff',
      }),
    )

  return React.createElement(
    PageComp,
    null,
    React.createElement(
      View,
      { style: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 24 } },
      React.createElement(
        Text,
        {
          style: {
            color: '#949ba4',
            fontSize: 12,
            fontWeight: '700',
            letterSpacing: 0.6,
            marginBottom: 10,
            marginLeft: 4,
          },
        },
        'VIDEO VOICE MESSAGE (NATIVE OGG/OPUS)',
      ),
      React.createElement(
        View,
        {
          style: {
            borderRadius: 20,
            backgroundColor: 'rgba(18, 20, 28, 0.88)',
            borderWidth: 1,
            borderColor: 'rgba(255, 255, 255, 0.16)',
            overflow: 'hidden',
          },
        },
        renderRow(
          renderCameraIcon(React, View, '#f2f3f5'),
          'Show Chat Bar Button',
          'Adds a quick video message button directly to the chat input bar',
          state.showChatButton !== false,
          (v: boolean) => setFlag('showChatButton', v),
          false,
        ),
        renderRow(
          renderSlashBadgeIcon(React, View, '#f2f3f5'),
          'Enable /videovoicemessage',
          'Allows sending video voice messages via slash command',
          state.enableCommand !== false,
          (v: boolean) => setFlag('enableCommand', v),
          false,
        ),
        renderRow(
          renderWaveformPlayBadgeIcon(React, View, '#f2f3f5'),
          'Confirm & Preview Before Sending',
          'Review your converted audio and waveform before it sends',
          state.confirmSend !== false,
          (v: boolean) => setFlag('confirmSend', v),
          true,
        ),
      ),
    ),
  )
}

export default plugin({
  jsonStorage: { load: true, default: DefaultSettings },
  start(ctx: any) {
    const { cleanup, jsonStorage } = ctx
    activeStorage = jsonStorage
    const { getModules, filters } = valenced.modules.finders
    const { withProps, createFilterGenerator } = filters
    const { after } = valenced.patcher
    const React = valenced.react.React
    const RN = valenced.react.ReactNative

    try {
      const lookupIcon = valenced.discord?.utils?.lookupGeneratedIconComponent
      if (lookupIcon) VideoIconComp = lookupIcon('VideoIcon') || lookupIcon('FilmIcon') || lookupIcon('MicrophoneIcon')
    } catch {}

    const addStore = (m: any) => {
      if (m && typeof m.getChannelId === 'function' && !selectedChannelStores.includes(m)) {
        selectedChannelStores.push(m)
      }
    }
    cleanup(getModules(withProps('getVoiceChannelId', 'getChannelId'), addStore))
    cleanup(getModules(withProps('getChannelId', 'getLastSelectedChannelId'), addStore))
    cleanup(getModules(withProps('getChannel', 'hasChannel'), (m: any) => { ChannelStore = m }, { max: 1 }))
    cleanup(getModules(withProps('getChannelId', 'getRTCConnectionId'), (m: any) => { RTCConnectionStore = m }, { max: 1 }))
    cleanup(getModules(withProps('can', 'computePermissions'), (m: any) => { PermissionStore = m }, { max: 1 }))
    cleanup(getModules(withProps('SEND_VOICE_MESSAGES', 'SEND_MESSAGES'), (m: any) => { DiscordPermissions = m }, { max: 1 }))
    cleanup(getModules(withProps('get', 'post', 'patch', 'del'), (m: any) => { RestAPI = m }, { max: 1 }))
    cleanup(getModules(withProps('getPendingReply'), (store: any) => {
      PendingReplyStore = store
    }, { max: 1 }))

    cleanup(getModules(withProps('dispatch', 'subscribe'), (disp: any) => {
      if (!disp || typeof disp.subscribe !== 'function' || subscribedDispatchers.has(disp)) return
      subscribedDispatchers.add(disp)
      if (!FluxDispatcher) FluxDispatcher = disp
      const onSelect = (action: any) => {
        const cid = action?.channelId
        if (isSnowflake(cid)) {
          lastObservedStoreChannelId = cid
          lastSelectAt = Date.now()
          lastValidChannelId = cid
          if (!isVoiceOrStageChannel(cid)) {
            lastFluxChannelId = null
            lastFluxAt = 0
          }
        }
      }
      const onFluxChat = (action: any) => {
        if (action?.type === 'LOAD_MESSAGES_SUCCESS' && (action?.isBefore || action?.isAfter)) return
        const cid = action?.channelId
        if (!isSnowflake(cid)) return
        const storeCid = readStoreChannelId()
        if (cid === storeCid || isVoiceOrStageChannel(cid)) {
          lastFluxChannelId = cid
          lastFluxAt = Date.now()
          lastValidChannelId = cid
        }
      }
      disp.subscribe('CHANNEL_SELECT', onSelect)
      disp.subscribe('LOAD_MESSAGES_SUCCESS', onFluxChat)
      disp.subscribe('LOAD_MESSAGES', onFluxChat)
      disp.subscribe('VOICE_CHANNEL_SELECT', onFluxChat)
      cleanup(() => {
        try {
          disp.unsubscribe?.('CHANNEL_SELECT', onSelect)
          disp.unsubscribe?.('LOAD_MESSAGES_SUCCESS', onFluxChat)
          disp.unsubscribe?.('LOAD_MESSAGES', onFluxChat)
          disp.unsubscribe?.('VOICE_CHANNEL_SELECT', onFluxChat)
        } catch {}
      })
    }))

    FileModule = valenced.discord?.native?.FileModule || RN?.NativeModules?.DCDFileManager || RN?.NativeModules?.FileModule || null
    if (!FileModule) cleanup(getModules(withProps('getSize', 'readFile'), (m: any) => { FileModule = m }, { max: 1 }))

    if (typeof createFilterGenerator === 'function') {
      const withMemo = createFilterGenerator(
        (args: any[], _id: any, exports: any) => !!(exports?.type?.displayName === args[0]),
        (args: any[]) => `memo(${args[0]})`,
      )
      const withCompName = createFilterGenerator(
        (args: any[], _id: any, exports: any) =>
          exports?.type?.displayName === args[0] ||
          exports?.default?.displayName === args[0] ||
          exports?.default?.name === args[0] ||
          exports?.displayName === args[0],
        (args: any[]) => `comp(${args[0]})`,
      )
      let overlayHooked = false
      const attachOverlay = (mod: any) => {
        if (!mod) return
        const targetKey = typeof mod?.type === 'function' ? 'type' : (typeof mod?.default === 'function' ? 'default' : null)
        if (!targetKey) return
        const shouldMountOverlay = !overlayHooked
        overlayHooked = true
        cleanup(after(mod, targetKey, (tree: any, ...args: any[]) => {
          recordRenderedChannel(tree, args)
          if (!shouldMountOverlay || !tree) return tree
          return React.createElement(
            React.Fragment,
            null,
            tree,
            React.createElement(VoiceVmOverlay, { key: 'lifawaz-videovm-overlay' }),
          )
        }))
      }
      cleanup(getModules(withCompName('StandaloneChannelScreen'), attachOverlay, { max: 1 }))
      cleanup(getModules(withCompName('ChatView'), attachOverlay, { max: 1 }))
      cleanup(getModules(withCompName('Chat'), attachOverlay, { max: 1 }))
      cleanup(getModules(withCompName('Messages'), attachOverlay, { max: 1 }))

      cleanup(getModules(withMemo('ChatInputRightActions'), (mod: any) => {
        if (!mod?.type) return
        rightActionsHooked = true
        cleanup(after(mod, 'type', (tree: any, ...args: any[]) => {
          const cid = recordRenderedChannel(tree, args)
          return wrapWithChatButton(tree, React, RN, jsonStorage, false, cid)
        }))
      }, { max: 1 }))
      cleanup(getModules(withMemo('ChatInputSendButton'), (mod: any) => {
        if (!mod?.type) return
        cleanup(after(mod, 'type', (tree: any, ...args: any[]) => {
          const cid = recordRenderedChannel(tree, args)
          if (rightActionsHooked) return tree
          return wrapWithChatButton(tree, React, RN, jsonStorage, false, cid)
        }))
      }, { max: 1 }))
    }

    const getModuleWithImportedPath = valenced.discord?.utils?.modules?.finders?.getModuleWithImportedPath
    if (typeof getModuleWithImportedPath === 'function') {
      cleanup(getModuleWithImportedPath('modules/application_commands/ApplicationCommandBuiltIns.tsx', (mod: any) => {
        const cmds = mod?.BUILT_IN_COMMANDS || mod?.default?.BUILT_IN_COMMANDS
        if (cmds) registerBuiltInCommands(cmds, jsonStorage)
      }))
    }
    cleanup(getModules(withProps('BUILT_IN_COMMANDS'), (mod: any) => {
      const cmds = mod?.BUILT_IN_COMMANDS || mod?.default?.BUILT_IN_COMMANDS
      if (cmds) registerBuiltInCommands(cmds, jsonStorage)
    }, { max: 1 }))
  },
  stop() {
    activeStorage = null
    runtimeSettingsOverride = {}
    isSending = false
    if (pendingOpenTimer) { clearTimeout(pendingOpenTimer); pendingOpenTimer = null }
    selectedChannelStores = []
    mountedModalHosts.length = 0
    subscribedDispatchers.clear()
    FluxDispatcher = null
    lastObservedStoreChannelId = null
    lastSelectAt = 0
    lastFluxChannelId = null
    lastFluxAt = 0
    lastRenderedChannelId = null
    lastRenderedAt = 0
    lastValidChannelId = null
    rightActionsHooked = false
    chooserModalOpen = false
    convertingModalOpen = false
    previewModalOpen = false
    errorModalOpen = false
    for (const unpatch of patches.splice(0)) {
      try { unpatch() } catch {}
    }

    VideoIconComp = null

    try { void callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', []).catch(() => {}) } catch {}
    if (Array.isArray(builtInCommandsRef)) {
      for (const id of registeredCommandIds) {
        const idx = builtInCommandsRef.findIndex(c => c?.id === id)
        if (idx >= 0) builtInCommandsRef.splice(idx, 1)
      }
    }
    registeredCommandIds = []
    builtInCommandsRef = null
  },
  SettingsComponent,
})
