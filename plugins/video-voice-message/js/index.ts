import { callNativeMethod } from '@valenced/modules/native'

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
  channelId: string
}

let RestAPI: any = null
let SelectedChannelStore: any = null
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
let isBusy = false
let openChooserFn: ((channelId?: string) => void) | null = null
let lastFluxChannelId = ''
let lastMemoChatChannelId: string | null = null
let lastMemoChatSource: string = 'none'
let lastFluxActionType: string = 'none'
let navRef: any = null
let renderedChannelId = ''
const patches: Array<() => void> = []
let showErrorModalFn: ((msg: string) => void) | null = null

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

function getActiveChannelId(): string {
  const store = SelectedChannelStore || valenced.discord?.stores?.SelectedChannelStore
  const candidates = [
    store?.getChannelId?.(),
    lastFluxChannelId,
    store?.getVoiceChannelId?.(),
    store?.getLastSelectedChannelId?.(),
  ]
  return candidates.map(value => String(value || '').trim()).find(value => /^\d{17,21}$/.test(value)) || ''
}

function checkVoiceMessagePermission(channelId: string): string | null {
  const ch = ChannelStore?.getChannel?.(channelId)
  if (ch?.guild_id && PermissionStore?.can) {
    const sendMessages = DiscordPermissions?.SEND_MESSAGES ?? (BigInt(1) << BigInt(11))
    const attachFiles = DiscordPermissions?.ATTACH_FILES ?? (BigInt(1) << BigInt(15))
    const sendVoiceMessages = DiscordPermissions?.SEND_VOICE_MESSAGES ?? (BigInt(1) << BigInt(46))
    if (
      !PermissionStore.can(sendMessages, ch) ||
      !PermissionStore.can(attachFiles, ch) ||
      !PermissionStore.can(sendVoiceMessages, ch)
    ) {
      return "You don't have permission to send voice messages in this channel."
    }
  }
  return null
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
  const bytes = await readBytes(preview.path)
  if (!bytes.length) throw new Error('Converted OGG file is empty')

  const slotRes = await RestAPI.post({
    url: `/channels/${channelId}/attachments`,
    body: { files: [{ filename: 'voice-message.ogg', file_size: bytes.length, id: '0' }] },
  })
  const slotBody = slotRes?.body || slotRes
  const slot = slotBody?.attachments?.[0]
  if (!slot?.upload_url || !slot?.upload_filename) throw new Error('Failed to get upload URL')

  const putRes = await fetch(slot.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': 'audio/ogg' },
    body: bytes as any,
  })
  if (!putRes.ok) throw new Error(`Upload failed (${putRes.status})`)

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
    showErrorModalFn = (msg: string) => {
      if (chooserModalOpen || previewModalOpen || errorModalOpen) return
      setErrorOpen(String(msg || ''))
    }
    openChooserFn = (explicitChannelId?: string | null) => {
      if (chooserModalOpen || previewModalOpen || errorModalOpen) return
      const chId = /^\d{17,21}$/.test(String(explicitChannelId || ''))
        ? String(explicitChannelId)
        : getActiveChannelId()
      const permErr = checkVoiceMessagePermission(chId)
      if (permErr) {
        showErrorModalFn?.(permErr)
        return
      }
      if (isBusy) {
        showToast('BUSY', 'Already converting...')
        return
      }
      setTargetChannelId(chId)
      setChooserOpen(true)
    }
    return () => {
      openChooserFn = null
      showErrorModalFn = null
      chooserModalOpen = false
      previewModalOpen = false
      errorModalOpen = false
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
    try {
      await callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', [])
    } catch {}
  }

  const handlePickedPath = async (rawPath: string, displayName: string, chId: string) => {
    if (!rawPath || isBusy) return
    isBusy = true
    try {
      showToast('CONV', 'Converting to real OGG voice message...')
      const rawRes = await callNativeMethod('com.lifawaz.videovoicemessage.convertToOgg', [rawPath])
      const parsed = JSON.parse(String(rawRes || '{}'))
      if (!parsed.ok || !parsed.path) throw new Error(parsed.error || 'Native OGG conversion failed')

      const nextPreview: PreviewData = {
        path: parsed.path,
        name: displayName || rawPath.split('/').pop() || 'voice-message.ogg',
        durationSecs: parsed.durationSecs || 5,
        waveform: parsed.waveform || 'AEtWPyUaGA4OEAcA',
        channelId: chId,
      }

      if (getSettings(activeStorage).confirmSend === false) {
        if (!chId) throw new Error('Open a chat channel first')
        await uploadAndSendVoiceMessage(nextPreview, chId)
        showToast('SENT', 'Voice message sent!')
      } else {
        pausedPosMsRef.current = 0
        wasPlayingRef.current = false
        setCurrentPosMs(0)
        setIsPlaying(false)
        setPreviewOpen(nextPreview)
      }
    } catch (err: any) {
      if (isPermissionError(err)) {
        showErrorModalFn?.("You don't have permission to send voice messages in this channel.")
      } else {
        showToast('ERR', String(err?.message || 'Conversion failed'))
      }
    } finally {
      isBusy = false
    }
  }

  const pickVideo = async () => {
    const chId = targetChannelId || getActiveChannelId()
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
    const chId = targetChannelId || getActiveChannelId()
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
    if (!previewData || isBusy) return
    const snap = previewData
    const chId = snap.channelId
    isBusy = true
    try {
      if (!chId) throw new Error('Open a chat channel first')
      const permErr = checkVoiceMessagePermission(chId)
      if (permErr) {
        showErrorModalFn?.(permErr)
        return
      }
      await resetAll()
      await uploadAndSendVoiceMessage(snap, chId)
      showToast('SENT', 'Voice message sent!')
    } catch (err: any) {
      if (isPermissionError(err)) {
        showErrorModalFn?.("You don't have permission to send voice messages in this channel.")
      } else {
        showToast('ERR', String(err?.message || 'Failed to send voice message'))
      }
    } finally {
      isBusy = false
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

function extractChannelIdFromTreeOrFiber(node: any): string {
  const walkDown = (current: any, depth = 0): string => {
    if (!current || typeof current !== 'object' || depth > 20) return ''
    const p = current.props
    const cid = p?.channelId ?? p?.channel?.id
    if (cid != null && /^\d{17,21}$/.test(String(cid))) return String(cid)
    if (Array.isArray(p?.children)) {
      for (const child of p.children) {
        const found = walkDown(child, depth + 1)
        if (found) return found
      }
    } else if (p?.children) {
      return walkDown(p.children, depth + 1)
    }
    return ''
  }

  const downward = walkDown(node)
  if (downward) return downward

  let fiber = node?._owner
  let steps = 0
  while (fiber && steps < 40) {
    const candidates = [fiber.pendingProps, fiber.memoizedProps, fiber.stateNode?.props]
    for (const p of candidates) {
      if (!p || typeof p !== 'object') continue
      const cid = p.channelId ?? p.channel?.id ?? p.threadId ?? p.chatChannelId
      if (typeof cid === 'string' && /^\d{17,21}$/.test(cid)) return cid
    }
    fiber = fiber.return
    steps++
  }
  return ''
}

function hasVideoButtonKey(node: any, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 12) return false
  if (node.key === 'lifawaz-videovm-btn') return true
  const children = node.props?.children
  if (Array.isArray(children)) return children.some(child => hasVideoButtonKey(child, depth + 1))
  return children ? hasVideoButtonKey(children, depth + 1) : false
}

function hasOpenVideoModal(): boolean {
  return chooserModalOpen || previewModalOpen || errorModalOpen
}

function wrapWithChatButton(tree: any, React: any, RN: any, storage: any) {
  if (tree?.key === 'lifawaz-videovm-wrap' || hasVideoButtonKey(tree)) return tree
  try {
    const detectedChannelId = extractChannelIdFromTreeOrFiber(tree)
    if (detectedChannelId) renderedChannelId = detectedChannelId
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
          if (hasOpenVideoModal()) return
          try {
            const RN = valenced.react?.ReactNative
            const channelId = SelectedChannelStore?.getChannelId?.()
            const voiceChannelId = SelectedChannelStore?.getVoiceChannelId?.()
            const channelName = ChannelStore?.getChannel?.(channelId)?.name || 'dm'
            const voiceChannelName = ChannelStore?.getChannel?.(voiceChannelId)?.name || 'none'
            const route = navRef?.getCurrentRoute?.()
            const navInfo = route ? `${route.name}:${route.params?.channelId || route.params?.id || 'none'}` : 'none'
            const itemObj = tree?.props?.children?.[0]?.props?.item
            const itemKeys = itemObj && typeof itemObj === 'object' ? Object.keys(itemObj).slice(0, 8).join(',') : 'none'
            const children = Array.isArray(tree?.props?.children)
              ? tree.props.children.slice(0, 2)
              : tree?.props?.children ? [tree.props.children] : []
            const childKeys = children.map((c: any) => Object.keys(c?.props || {}).join(',')).join(' | ')
            const info = [
              `memoChat: ${lastMemoChatChannelId} (${lastMemoChatSource})`,
              `navRoute: ${navInfo}`,
              `itemKeys: ${itemKeys}`,
              `getChannelId: ${SelectedChannelStore?.getChannelId?.()}`,
              `getVoiceChannelId: ${voiceChannelId} (${voiceChannelName})`,
              `rtcChannelId: ${RTCConnectionStore?.getChannelId?.()}`,
              `lastFlux: ${lastFluxChannelId} (${lastFluxActionType})`,
              `treeKeys: ${Object.keys(tree?.props || {}).join(',')}`,
              `childKeys: ${childKeys}`,
            ].join('\\n')
            if (RN?.Alert?.alert) {
              RN.Alert.alert('VC Debug', info, [
                { text: 'Continue', onPress: () => openChooserFn?.(detectedChannelId || undefined) },
                { text: 'Cancel', style: 'cancel' },
              ])
              return
            }
          } catch {}
          if (openChooserFn) openChooserFn(detectedChannelId || undefined)
          else showToast('WAIT', 'Open a chat channel first')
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
      if (openChooserFn) openChooserFn(ctx?.channel?.id || '')
      else showToast('WAIT', 'Open a chat channel first')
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
    const { before, after } = valenced.patcher
    const React = valenced.react.React
    const RN = valenced.react.ReactNative

    try {
      const lookupIcon = valenced.discord?.utils?.lookupGeneratedIconComponent
      if (lookupIcon) VideoIconComp = lookupIcon('VideoIcon') || lookupIcon('FilmIcon') || lookupIcon('MicrophoneIcon')
    } catch {}

    cleanup(getModules(withProps('getVoiceChannelId', 'getChannelId'), (m: any) => {
      if (typeof m?.getChannelId !== 'function') return
      if (typeof m?.getLastSelectedChannelId === 'function' || !SelectedChannelStore) {
        SelectedChannelStore = m
      }
    }))
    cleanup(getModules(withProps('getChannel', 'hasChannel'), (m: any) => { ChannelStore = m }, { max: 1 }))
    cleanup(getModules(withProps('getChannelId', 'getRTCConnectionId'), (m: any) => { RTCConnectionStore = m }, { max: 1 }))
    cleanup(getModules(withProps('getCurrentRoute'), (m: any) => { navRef = m }, { max: 1 }))
    cleanup(getModules(withProps('can', 'computePermissions'), (m: any) => { PermissionStore = m }, { max: 1 }))
    cleanup(getModules(withProps('SEND_VOICE_MESSAGES', 'SEND_MESSAGES'), (m: any) => { DiscordPermissions = m }, { max: 1 }))
    cleanup(getModules(withProps('get', 'post', 'patch', 'del'), (m: any) => { RestAPI = m }, { max: 1 }))
    cleanup(getModules(withProps('getPendingReply'), (store: any) => {
      PendingReplyStore = store
    }, { max: 1 }))

    cleanup(getModules(withProps('dispatch', 'subscribe'), (m: any) => {
      if (typeof m?.subscribe !== 'function' || typeof m?.dispatch !== 'function') return
      if (typeof m?.register === 'function' || !FluxDispatcher) {
        FluxDispatcher = m
        const onCh = (action: any) => {
          const channelId = String(action?.channelId || '')
          if (/^\d{17,21}$/.test(channelId)) {
            lastFluxChannelId = channelId
            lastFluxActionType = String(action?.type || 'none')
          }
        }
        const onChannelSelect = (action: any) => {
          renderedChannelId = ''
          onCh(action)
        }
        try {
          FluxDispatcher.subscribe('CHANNEL_SELECT', onChannelSelect)
          FluxDispatcher.subscribe('VOICE_CHANNEL_SELECT', onCh)
          FluxDispatcher.subscribe('LOAD_MESSAGES_SUCCESS', onCh)
          FluxDispatcher.subscribe('ACK_MESSAGES', onCh)
          cleanup(() => {
            try { FluxDispatcher?.unsubscribe('CHANNEL_SELECT', onChannelSelect) } catch {}
            try { FluxDispatcher?.unsubscribe('VOICE_CHANNEL_SELECT', onCh) } catch {}
            try { FluxDispatcher?.unsubscribe('LOAD_MESSAGES_SUCCESS', onCh) } catch {}
            try { FluxDispatcher?.unsubscribe('ACK_MESSAGES', onCh) } catch {}
          })
        } catch {}
      }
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
      for (const name of ['ChatInput', 'ChatInputConnected', 'Chat', 'ChannelChat', 'VoiceChannelChat', 'MessagesConnected']) {
        cleanup(getModules(withMemo(name), (mod: any) => {
          if (typeof mod?.type !== 'function') return
          try {
            cleanup(before(mod, 'type', (...fnArgs: any[]) => {
              const props = Array.isArray(fnArgs[0]) ? fnArgs[0][0] : fnArgs[0]
              const cid = props?.channelId ?? props?.channel?.id ?? props?.route?.params?.channelId
              if (typeof cid === 'string' && /^\d{17,21}$/.test(cid)) {
                lastMemoChatChannelId = cid
                lastMemoChatSource = name
              }
            }))
          } catch {}
        }))
      }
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
    rightActionsHooked = false
    chooserModalOpen = false
    previewModalOpen = false
    errorModalOpen = false
    renderedChannelId = ''
    for (const unpatch of patches.splice(0)) {
      try { unpatch() } catch {}
    }
    showErrorModalFn = null
    VideoIconComp = null
    openChooserFn = null
    try { callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', []) } catch {}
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