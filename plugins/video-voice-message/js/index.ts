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
let builtInCommandsRef: any[] | null = null
let registeredCommandIds: string[] = []
let rightActionsHooked = false
let chooserModalOpen = false
let previewModalOpen = false
let errorModalOpen = false
let isSending = false
let lastObservedStoreChannelId: string | null = null
let lastSelectAt = 0
let lastFluxChannelId: string | null = null
let lastFluxAt = 0
let lastValidChannelId: string | null = null
const subscribedDispatchers = new Set<any>()
type ModalHostApi = {
  openChooser: (cid: string | null) => void;
  openError: (msg: string) => void;
  openPreview: (fileInfo: any) => void;
};
const mountedModalHosts: ModalHostApi[] = [];

function getActiveModalHost(): ModalHostApi | null {
  return mountedModalHosts.length > 0 ? mountedModalHosts[mountedModalHosts.length - 1] : null;
}

const patches: Array<() => void> = [];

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
  return Object.assign({}, DefaultSettings, storage?.cache || {})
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

function getActiveChannelId(): string | null {
  const storeCid = readStoreChannelId()
  if (isSnowflake(storeCid) && storeCid !== lastObservedStoreChannelId) {
    lastObservedStoreChannelId = storeCid
    lastSelectAt = Date.now()
    lastValidChannelId = storeCid
  }
  if (isSnowflake(lastFluxChannelId) && lastFluxAt > lastSelectAt) {
    return lastFluxChannelId
  }
  if (isSnowflake(storeCid)) return storeCid
  if (isSnowflake(lastFluxChannelId)) return lastFluxChannelId
  if (isSnowflake(lastObservedStoreChannelId)) return lastObservedStoreChannelId
  return isSnowflake(lastValidChannelId) ? lastValidChannelId : null
}

function getNoChannelMessage(): string {
  return 'Open a chat channel first'
}

function openChooser(channelId: string | null) {
  const host = getActiveModalHost();
  if (!host) {
    showToast('NOTREADY', 'Video voice menu is still loading. Try again.');
    return;
  }
  host.openChooser(channelId);
}

function openErrorModal(msg: string) {
  const host = getActiveModalHost();
  if (!host) {
    showToast('NOTREADY', 'Video voice menu is still loading. Try again.');
    return;
  }
  host.openError(msg);
}

function openPreviewModal(fileInfo: any) {
  const host = getActiveModalHost();
  if (!host) {
    showToast('NOTREADY', 'Video voice menu is still loading. Try again.');
    return;
  }
  host.openPreview(fileInfo);
}

function canSendVoiceInChannel(channelId: string): boolean {
  if (!ChannelStore || typeof ChannelStore.getChannel !== 'function') return true;
  if (!PermissionStore || typeof PermissionStore.can !== 'function') return true;

  try {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return false;
    if (!channel.guild_id) return true; // DMs and Group DMs

    const SEND_MESSAGES = 1n << 11n;
    const SEND_VOICE_MESSAGES = 1n << 46n;
    return Boolean(
      PermissionStore.can(SEND_MESSAGES, channel) &&
      PermissionStore.can(SEND_VOICE_MESSAGES, channel)
    );
  } catch {
    return false;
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

async function uploadAndSendVoiceMessage(preview: PreviewData, channelId: string) {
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
      let uploadState: any = { status: 'running' }
      while (uploadState.status === 'running') {
        await sleep(150)
        const pollUploadRes = await callNativeMethod('com.lifawaz.videovoicemessage.pollUploadOgg', [uploadStarted.jobId])
        uploadState = JSON.parse(String(pollUploadRes || '{}'))
      }
      if (uploadState.status !== 'done' || !uploadState.ok) {
        throw new Error(uploadState.error || 'Native OGG upload failed')
      }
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

function VoiceVmOverlay() {
  const React = valenced.react.React
  const RN = valenced.react.ReactNative
  const { Modal, View, Text, Pressable } = RN

  const [chooserVisible, setChooserVisible] = React.useState(false)
  const [targetChannelId, setTargetChannelId] = React.useState('')
  const [previewData, setPreviewData] = React.useState(null as PreviewData | null)
  const [isPlaying, setIsPlaying] = React.useState(false)
  const [currentPosMs, setCurrentPosMs] = React.useState(0)
  const [waveformWidth, setWaveformWidth] = React.useState(160)
  const [errorMsg, setErrorMsg] = React.useState('')

  const setChooserOpen = (visible: boolean) => {
    chooserModalOpen = visible
    setChooserVisible(visible)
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
        if (isSending || chooserModalOpen || previewModalOpen || errorModalOpen) return;
        const activeChannelId = getActiveChannelId();
        const chId = isSnowflake(activeChannelId)
          ? activeChannelId
          : (isSnowflake(cid) ? cid : '');
        if (isSnowflake(chId)) lastValidChannelId = chId;
        if (!isSnowflake(chId)) {
          showToast('NOCHANNEL', getNoChannelMessage());
          return;
        }
        if (!canSendVoiceInChannel(chId)) {
          host.openError("You don't have permission to send voice messages in this channel.");
          return;
        }
        if (isSending) {
          showToast('BUSY', 'Already converting...');
          return;
        }
        setTargetChannelId(chId);
        setChooserOpen(true);
      },
      openError: (msg: string) => {
        if (chooserModalOpen || previewModalOpen || errorModalOpen) return;
        setErrorOpen(String(msg || ''));
      },
      openPreview: (fileInfo: any) => {
        setPreviewOpen(fileInfo);
      },
    };
    const existingIdx = mountedModalHosts.indexOf(host);
    if (existingIdx >= 0) mountedModalHosts.splice(existingIdx, 1);
    mountedModalHosts.push(host);
    return () => {
      const idx = mountedModalHosts.indexOf(host);
      if (idx >= 0) mountedModalHosts.splice(idx, 1);
      clearPoll();
    };
  }, []);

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
    try {
      await callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', [])
    } catch {}
  }

  const handlePickedPath = async (rawPath: string, displayName: string, chId: string) => {
    if (!rawPath || isSending) return
    isSending = true
    try {
      showToast('CONV', 'Converting to real OGG voice message...')
      const startRes = await callNativeMethod('com.lifawaz.videovoicemessage.startConvertToOgg', [rawPath])
      const started = JSON.parse(String(startRes || '{}'))
      if (!started.ok || !started.jobId) throw new Error(started.error || 'Native OGG conversion could not start')
      const convertDeadline = Date.now() + 5 * 60 * 1000
      let parsed: any = { status: 'running' }
      while (parsed.status === 'running') {
        if (Date.now() >= convertDeadline) throw new Error('Video conversion timed out after 5 minutes')
        await sleep(150)
        const pollRes = await callNativeMethod('com.lifawaz.videovoicemessage.pollConvertToOgg', [started.jobId])
        parsed = JSON.parse(String(pollRes || '{}'))
      }
      if (parsed.status !== 'done' || !parsed.ok || !parsed.path) throw new Error(parsed.error || 'Native OGG conversion failed')

      const nextPreview: PreviewData = {
        path: parsed.path,
        name: displayName || rawPath.split('/').pop() || 'voice-message.ogg',
        durationSecs: parsed.durationSecs || 5,
        waveform: parsed.waveform || 'AEtWPyUaGA4OEAcA',
        fileSize: Number(parsed.fileSize) || 0,
        channelId: chId,
      }

      if (getSettings(activeStorage).confirmSend === false) {
        const freshChannelId = getActiveChannelId()
        const sendChannelId = isSnowflake(freshChannelId) ? freshChannelId : chId
        if (!isSnowflake(sendChannelId)) {
          showToast('NOCHANNEL', getNoChannelMessage())
          return
        }
        nextPreview.channelId = sendChannelId
        await uploadAndSendVoiceMessage(nextPreview, sendChannelId)
        showToast('SENT', 'Voice message sent!')
      } else {
        pausedPosMsRef.current = 0
        wasPlayingRef.current = false
        setCurrentPosMs(0)
        setIsPlaying(false)
        openPreviewModal(nextPreview)
      }
    } catch (err: any) {
      if (isPermissionError(err)) {
        openErrorModal("You don't have permission to send voice messages in this channel.")
      } else {
        showToast('ERR', String(err?.message || 'Conversion failed'))
      }
    } finally {
      isSending = false;
    }
  }

  const pickVideo = async () => {
    const chId = getActiveChannelId()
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
      await handlePickedPath(media.path, name, chId)
    } catch (err: any) {
      if (err?.code !== 'E_PICKER_CANCELLED') {
        showToast('ERR', String(err?.message || 'Could not pick video'))
      }
    }
  }

  const pickAudio = async () => {
    const chId = getActiveChannelId()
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
      await handlePickedPath(path, name, chId)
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
      const freshChannelId = getActiveChannelId()
      const chId = isSnowflake(freshChannelId) ? freshChannelId : snap.channelId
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
      isSending = false;
    }
  }

  const bars = previewData ? decodeWaveformBars(previewData.waveform, 28) : []
  const totalMs = (previewData?.durationSecs || 1) * 1000
  const progress = Math.max(0, Math.min(1, currentPosMs / totalMs))
  const litCount = currentPosMs > 0 || isPlaying ? Math.floor(progress * bars.length) : 0
  const displayTime = formatDuration(
    currentPosMs > 0 || isPlaying ? Math.floor(currentPosMs / 1000) : (previewData?.durationSecs || 0),
  )

  return React.createElement(
    View,
    { style: { width: 0, height: 0 } },
    React.createElement(
      Modal,
      { visible: !!errorMsg, transparent: true, animationType: 'fade', onRequestClose: () => setErrorOpen('') },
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
    ),
    React.createElement(
      Modal,
      { visible: chooserVisible, transparent: true, animationType: 'fade', onRequestClose: () => setChooserOpen(false) },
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
    ),
    React.createElement(
      Modal,
      { visible: !!previewData, transparent: true, animationType: 'fade', onRequestClose: resetAll },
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
    ),
  )
}

function hasOpenVideoModal(): boolean {
  return chooserModalOpen || previewModalOpen || errorModalOpen
}

function wrapWithChatButton(tree: any, React: any, RN: any, storage: any) {
  if (tree?.key === 'lifawaz-videovm-wrap') return tree
  try {
    if (!getSettings(storage).showChatButton) return tree
    const Pressable = RN.Pressable || RN.TouchableOpacity
    const { View, Text } = RN
    if (!Pressable || !View || !Text) return tree

    const iconEl = VideoIconComp
      ? React.createElement(VideoIconComp, {
          size: 'md',
          color: 'interactive-normal',
          style: { width: 22, height: 22, tintColor: '#b5bac1' },
        })
      : React.createElement(Text, { style: { fontSize: 18, color: '#b5bac1', fontWeight: '700' } }, '▶')

    const btn = React.createElement(
      Pressable,
      {
        key: 'lifawaz-videovm-btn',
        hitSlop: { top: 8, bottom: 8, left: 6, right: 6 },
        accessibilityLabel: 'Send Video Voice Message',
        onPress: () => {
          if (isSending || chooserModalOpen || previewModalOpen || errorModalOpen) return
          openChooser(getActiveChannelId())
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

    return React.createElement(
      View,
      { key: 'lifawaz-videovm-wrap', style: { flexDirection: 'row', alignItems: 'center' } },
      React.createElement(VoiceVmOverlay, { key: 'lifawaz-videovm-overlay' }),
      btn,
      tree || null,
    )
  } catch {}
  return tree
}

function registerBuiltInCommands(cmds: any[], jsonStorage: any) {
  if (!Array.isArray(cmds)) return
  builtInCommandsRef = cmds
  const cmd = {
    id: 'lifawaz-videovm-videovoicemessage',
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
      if (!getSettings(jsonStorage).enableCommand) {
        showToast('CMDOFF', '/videovoicemessage is disabled in settings')
        return
      }
      const freshChannelId = getActiveChannelId()
      if (!isSnowflake(freshChannelId)) {
        showToast('NOCHANNEL', getNoChannelMessage())
        return
      }
      const host = getActiveModalHost();
      if (!host) {
        showToast('NOTREADY', 'Video voice menu is still loading. Try again.');
        return;
      }
      host.openChooser(freshChannelId)
    },
  }
  const idx = cmds.findIndex(c => c?.id === cmd.id)
  if (idx >= 0) cmds.splice(idx, 1)
  cmds.push(cmd)
  if (!registeredCommandIds.includes(cmd.id)) registeredCommandIds.push(cmd.id)
}

function SettingsComponent(props: any) {
  const React = valenced.react.React
  const RN = valenced.react.ReactNative
  const PageComp = valenced.components.Page
  const Design = valenced.discord.design.Design
  const storage = props?.jsonStorage || props?.api?.jsonStorage || activeStorage
  const state = storage?.use ? Object.assign({}, DefaultSettings, storage.use()) : getSettings(storage)
  const setFlag = (key: string, val: boolean) => storage?.set?.({ [key]: !!val })

  return React.createElement(
    PageComp,
    null,
    React.createElement(
      Design.Stack,
      { spacing: 16 },
      React.createElement(
        Design.TableRowGroup,
        { title: 'Video Voice Message (Native OGG/Opus)' },
        React.createElement(
          RN.View,
          { style: { padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' } },
          React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '600' } }, 'Show Chat Bar Button'),
          React.createElement(RN.Switch, {
            value: state.showChatButton !== false,
            onValueChange: (v: boolean) => setFlag('showChatButton', v),
          }),
        ),
        React.createElement(
          RN.View,
          { style: { padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' } },
          React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '600' } }, 'Enable /videovoicemessage'),
          React.createElement(RN.Switch, {
            value: state.enableCommand !== false,
            onValueChange: (v: boolean) => setFlag('enableCommand', v),
          }),
        ),
        React.createElement(
          RN.View,
          { style: { padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' } },
          React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '600' } }, 'Confirm & Preview Before Sending'),
          React.createElement(RN.Switch, {
            value: state.confirmSend !== false,
            onValueChange: (v: boolean) => setFlag('confirmSend', v),
          }),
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
        }
      }
      const onFluxChat = (action: any) => {
        if (action?.type === 'LOAD_MESSAGES_SUCCESS' && (action?.isBefore || action?.isAfter)) return
        const cid = action?.channelId
        if (isSnowflake(cid)) {
          lastFluxChannelId = cid
          lastFluxAt = Date.now()
          lastValidChannelId = cid
        }
      }
      disp.subscribe('CHANNEL_SELECT', onSelect)
      disp.subscribe('LOAD_MESSAGES_SUCCESS', onFluxChat)
      disp.subscribe('LOAD_MESSAGES', onFluxChat)
      disp.subscribe('VOICE_CHANNEL_SELECT', onFluxChat)
      disp.subscribe('CHANNEL_PRELOAD', onFluxChat)
      disp.subscribe('ACK_MESSAGES', onFluxChat)
      cleanup(() => {
        try {
          disp.unsubscribe?.('CHANNEL_SELECT', onSelect)
          disp.unsubscribe?.('LOAD_MESSAGES_SUCCESS', onFluxChat)
          disp.unsubscribe?.('LOAD_MESSAGES', onFluxChat)
          disp.unsubscribe?.('VOICE_CHANNEL_SELECT', onFluxChat)
          disp.unsubscribe?.('CHANNEL_PRELOAD', onFluxChat)
          disp.unsubscribe?.('ACK_MESSAGES', onFluxChat)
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
      cleanup(getModules(withMemo('ChatInputRightActions'), (mod: any) => {
        if (!mod?.type) return
        rightActionsHooked = true
        cleanup(after(mod, 'type', (tree: any) => {
          return wrapWithChatButton(tree, React, RN, jsonStorage)
        }))
      }, { max: 1 }))
      cleanup(getModules(withMemo('ChatInputSendButton'), (mod: any) => {
        if (!mod?.type) return
        cleanup(after(mod, 'type', (tree: any) => {
          if (rightActionsHooked) return tree
          return wrapWithChatButton(tree, React, RN, jsonStorage)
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
    isSending = false
    selectedChannelStores = []
    mountedModalHosts.length = 0;
    subscribedDispatchers.clear()
    FluxDispatcher = null
    lastObservedStoreChannelId = null
    lastSelectAt = 0
    lastFluxChannelId = null
    lastFluxAt = 0
    lastValidChannelId = null
    rightActionsHooked = false
    chooserModalOpen = false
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