import { callNativeMethod } from '@valenced/modules/native'

declare const plugin: any
declare const valenced: any

const DefaultSettings = {
  showChatButton: true,
  enableCommand: true,
  confirmSend: true,
}

let RestAPI: any = null
let SelectedChannelStore: any = null
let PendingReplyStore: any = null
let FluxDispatcher: any = null
let FileModule: any = null
let VideoIconComp: any = null
let MicrophoneIconComp: any = null
let TrashIconComp: any = null
let SendIconComp: any = null
let activeStorage: any = null
let builtInCommandsRef: any[] | null = null
let registeredCommandIds: string[] = []
let rightActionsHooked = false
let isSending = false
let openVoiceVmOverlay: ((channelId?: string) => void) | null = null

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

function getPicker() {
  const RN = valenced.react?.ReactNative
  if (!RN) return null
  try {
    const tm = RN.TurboModuleRegistry?.get?.('RNCImageCropPicker')
    if (tm) return tm
  } catch {}
  return RN.NativeModules?.RNCImageCropPicker || null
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

function formatDuration(value: any) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function getDocumentPicker(RN: any) {
  try {
    return RN?.TurboModuleRegistry?.get?.('RNDocumentPicker') || RN?.NativeModules?.RNDocumentPicker || null
  } catch {
    return RN?.NativeModules?.RNDocumentPicker || null
  }
}

async function pickAudioOrVoiceFile(RN: any) {
  const picker = getDocumentPicker(RN)
  if (!picker?.pick) throw new Error('Audio / file picker not available')
  const result = await picker.pick({
    type: ['audio/*', 'video/*'],
    allowMultiSelection: false,
    copyTo: 'cachesDirectory',
  })
  const item = Array.isArray(result) ? result[0] : result
  if (!item) return null
  const path = item.fileCopyUri || item.uri
  if (!path) throw new Error('Selected file has no usable URI')
  return {
    path: String(path),
    displayName: String(item.name || path.split('/').pop() || 'selected file'),
  }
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

async function uploadAndSendOgg(parsed: any, targetChannelId: string) {
  const bytes = await readBytes(String(parsed.path))
  if (!bytes.length) throw new Error('Converted OGG file is empty')

  const slotRes = await RestAPI.post({
    url: `/channels/${targetChannelId}/attachments`,
    body: {
      files: [{ filename: 'voice-message.ogg', file_size: bytes.length, id: '0' }],
    },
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
    channel_id: targetChannelId,
    type: 0,
    tts: false,
    flags: 8192,
    attachments: [{
      id: '0',
      filename: 'voice-message.ogg',
      uploaded_filename: slot.upload_filename,
      duration_secs: parsed.durationSecs || 5,
      waveform: parsed.waveform || 'AEtWPyUaGA4OEAcA',
    }],
  }

  const pendingReply = PendingReplyStore?.getPendingReply?.(targetChannelId)
  if (pendingReply?.message?.id) {
    msgBody.message_reference = {
      channel_id: pendingReply.channel?.id || targetChannelId,
      message_id: pendingReply.message.id,
    }
    msgBody.allowed_mentions = {
      parse: ['users', 'roles', 'everyone'],
      replied_user: pendingReply.shouldMention !== false,
    }
  }

  await RestAPI.post({
    url: `/channels/${targetChannelId}/messages`,
    body: msgBody,
  })

  if (pendingReply) {
    try {
      FluxDispatcher?.dispatch?.({ type: 'DELETE_PENDING_REPLY', channelId: targetChannelId })
    } catch {}
  }
}

function pickAndSendVideoVoiceMessage(channelIdOverride?: string, storage: any = activeStorage) {
  const targetChannelId =
    String(channelIdOverride || '').trim() || SelectedChannelStore?.getChannelId?.() || ''
  if (!targetChannelId) {
    showToast('NOCH', 'Open a channel first')
    return
  }
  if (!RestAPI?.post) {
    showToast('NOREST', 'Discord RestAPI not ready')
    return
  }
  if (!openVoiceVmOverlay) {
    showToast('NOUI', 'Open the chat screen first')
    return
  }
  openVoiceVmOverlay(targetChannelId)
}

function VoiceVmOverlay(props: any) {
  const React = valenced.react.React
  const RN = valenced.react.ReactNative
  const [visible, setVisible] = React.useState(false)
  const [mode, setMode] = React.useState('chooser')
  const [targetChannelId, setTargetChannelId] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [preview, setPreview] = React.useState<any>(null)
  const [isPlaying, setIsPlaying] = React.useState(false)
  const [currentPosMs, setCurrentPosMs] = React.useState(0)
  const pausedPosMsRef = React.useRef(0)
  const [waveformWidth, setWaveformWidth] = React.useState(0)
  const pollRef = React.useRef<any>(null)
  const storage = props?.storage || activeStorage

  React.useEffect(() => {
    openVoiceVmOverlay = (channelId?: string) => {
      const channel = String(channelId || '').trim() || SelectedChannelStore?.getChannelId?.() || ''
      if (!channel) {
        showToast('NOCH', 'Open a channel first')
        return
      }
      setTargetChannelId(channel)
      setMode('chooser')
      setVisible(true)
    }
    return () => {
      if (openVoiceVmOverlay) openVoiceVmOverlay = null
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = null
      void callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', []).catch(() => {})
    }
  }, [])

  React.useEffect(() => {
    if (!isPlaying || !preview?.path) {
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = null
      return
    }
    pollRef.current = setInterval(async () => {
      try {
        const rawState = await callNativeMethod('com.lifawaz.videovoicemessage.getPreviewState', [])
        const state = typeof rawState === 'string' ? JSON.parse(rawState || '{}') : rawState
        if (state?.playing) {
          const positionMs = Math.max(0, Number(state.positionMs) || 0)
          if (!(positionMs === 0 && pausedPosMsRef.current > 300)) {
            setCurrentPosMs(positionMs)
            pausedPosMsRef.current = positionMs
          }
        } else {
          setIsPlaying(false)
          setCurrentPosMs(0)
          pausedPosMsRef.current = 0
        }
      } catch {
        setIsPlaying(false)
      }
    }, 150)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [isPlaying, preview?.path])

  const closeOverlay = async () => {
    try { await callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', []) } catch {}
    setIsPlaying(false)
    setCurrentPosMs(0)
    pausedPosMsRef.current = 0
    setVisible(false)
    setBusy(false)
    setPreview(null)
    setMode('chooser')
  }

  const convertPickedFile = async (media: any) => {
    if (!media?.path || busy || isSending) return
    setBusy(true)
    isSending = true
    try {
      showToast('CONV', 'Converting to real OGG voice message...')
      const rawRes = await callNativeMethod('com.lifawaz.videovoicemessage.convertToOgg', [media.path])
      const parsed = JSON.parse(String(rawRes || '{}'))
      if (!parsed.ok || !parsed.path) throw new Error(parsed.error || 'Native OGG conversion failed')
      const nextPreview = {
        path: String(parsed.path),
        durationSecs: Number(parsed.durationSecs) || 0,
        waveform: String(parsed.waveform || ''),
        displayName: String(media.displayName || 'voice-message.ogg'),
      }
      setPreview(nextPreview)
      setCurrentPosMs(0)
      pausedPosMsRef.current = 0
      if (getSettings(storage).confirmSend === false) {
        await uploadAndSendOgg(parsed, targetChannelId)
        showToast('SENT', 'Voice message sent!')
        await closeOverlay()
      } else {
        setMode('preview')
      }
    } catch (err: any) {
      showToast('ERR', String(err?.message || 'Failed to convert or send file'))
      setPreview(null)
      setMode('chooser')
    } finally {
      isSending = false
      setBusy(false)
    }
  }

  const chooseVideo = async () => {
    try {
      const picker = getPicker()
      if (!picker?.openPicker) throw new Error('Video picker not available')
      const picked = await picker.openPicker({ mediaType: 'video', multiple: false })
      if (!picked?.path) return
      await convertPickedFile({
        path: String(picked.path),
        displayName: String(picked.filename || picked.path.split('/').pop() || 'video'),
      })
    } catch (err: any) {
      if (err?.code !== 'E_PICKER_CANCELLED') showToast('ERR', String(err?.message || 'Failed to pick video'))
    }
  }

  const chooseAudio = async () => {
    try {
      const picked = await pickAudioOrVoiceFile(RN)
      if (picked) await convertPickedFile(picked)
    } catch (err: any) {
      if (err?.code !== 'E_PICKER_CANCELLED' && err?.code !== 'DOCUMENT_PICKER_CANCELED') {
        showToast('ERR', String(err?.message || 'Failed to pick audio file'))
      }
    }
  }

  const togglePreview = async () => {
    if (!preview?.path) return
    try {
      if (isPlaying) {
        await callNativeMethod('com.lifawaz.videovoicemessage.pausePreview', [])
        pausedPosMsRef.current = currentPosMs
        setIsPlaying(false)
        if (pollRef.current) clearInterval(pollRef.current)
        pollRef.current = null
      } else {
        setCurrentPosMs(pausedPosMsRef.current)
        await callNativeMethod('com.lifawaz.videovoicemessage.playPreview', [preview.path])
        setIsPlaying(true)
      }
    } catch (err: any) {
      setIsPlaying(false)
      showToast('PREVIEW', String(err?.message || 'Unable to play preview'))
    }
  }

  const discardPreview = async () => {
    try { await callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', []) } catch {}
    setVisible(false)
    setPreview(null)
    setIsPlaying(false)
    setCurrentPosMs(0)
    pausedPosMsRef.current = 0
    setMode('chooser')
  }

  const sendPreview = async () => {
    if (!preview?.path || busy || isSending) return
    setBusy(true)
    isSending = true
    try {
      await callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', [])
      setVisible(false)
      setPreview(null)
      setIsPlaying(false)
      setCurrentPosMs(0)
      pausedPosMsRef.current = 0
      setMode('chooser')
      showToast('UPLOAD', 'Uploading voice message...')
      await uploadAndSendOgg(preview, targetChannelId)
      showToast('SENT', 'Voice message sent!')
      await closeOverlay()
    } catch (err: any) {
      showToast('ERR', String(err?.message || 'Failed to send voice message'))
    } finally {
      isSending = false
      setBusy(false)
    }
  }

  const shape = (style: any) => React.createElement(RN.View, { style })
  const playIcon = () => shape({ width: 0, height: 0, borderTopWidth: 6, borderBottomWidth: 6, borderLeftWidth: 10, borderTopColor: 'transparent', borderBottomColor: 'transparent', borderLeftColor: '#ffffff', marginLeft: 2 })
  const pauseIcon = () => React.createElement(RN.View, { style: { flexDirection: 'row', gap: 3 } },
    shape({ width: 3, height: 12, borderRadius: 1.5, backgroundColor: '#ffffff' }),
    shape({ width: 3, height: 12, borderRadius: 1.5, backgroundColor: '#ffffff' }),
  )
  const crossIcon = () => React.createElement(RN.View, { style: { width: 16, height: 16, alignItems: 'center', justifyContent: 'center' } },
    shape({ position: 'absolute', width: 14, height: 2, borderRadius: 1, backgroundColor: '#ffffff', transform: [{ rotate: '45deg' }] }),
    shape({ position: 'absolute', width: 14, height: 2, borderRadius: 1, backgroundColor: '#ffffff', transform: [{ rotate: '-45deg' }] }),
  )
  const sendIcon = () => shape({ width: 10, height: 10, borderTopWidth: 2.5, borderRightWidth: 2.5, borderColor: '#ffffff', transform: [{ rotate: '45deg' }], marginRight: 3 })
  const cameraIcon = (color: string) => React.createElement(RN.View, { style: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' } },
    shape({ width: 13, height: 10, borderRadius: 2.5, backgroundColor: color }),
    shape({ width: 0, height: 0, marginLeft: 1.5, borderTopWidth: 3.5, borderBottomWidth: 3.5, borderRightWidth: 5, borderTopColor: 'transparent', borderBottomColor: 'transparent', borderRightColor: color }),
  )
  const micIcon = () => React.createElement(RN.View, { style: { width: 18, height: 18, alignItems: 'center', justifyContent: 'center' } },
    shape({ width: 7, height: 10, borderRadius: 3.5, backgroundColor: '#ffffff' }),
    shape({ width: 13, height: 7, marginTop: -5, borderBottomLeftRadius: 7, borderBottomRightRadius: 7, borderWidth: 1.6, borderTopWidth: 0, borderColor: '#ffffff' }),
    shape({ width: 1.8, height: 2.5, backgroundColor: '#ffffff' }),
    shape({ width: 8, height: 1.8, borderRadius: 1, backgroundColor: '#ffffff' }),
  )

  const optionButton = (label: string, iconNode: any, onPress: () => void, disabled = false) =>
    React.createElement(
      RN.Pressable,
      {
        onPress,
        disabled,
        style: {
          height: 44,
          borderRadius: 14,
          paddingHorizontal: 14,
          marginBottom: 8,
          backgroundColor: 'rgba(255, 255, 255, 0.07)',
          borderColor: 'rgba(255, 255, 255, 0.10)',
          borderWidth: 1,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          opacity: disabled ? 0.55 : 1,
        },
      },
      React.createElement(
        RN.View,
        { style: { flexDirection: 'row', alignItems: 'center', gap: 10 } },
        iconNode,
        React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 14, fontWeight: '600' } }, label),
      ),
      shape({ width: 7, height: 7, borderTopWidth: 1.5, borderRightWidth: 1.5, borderColor: '#72767d', transform: [{ rotate: '45deg' }] }),
    )

  const backdrop = { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'center', alignItems: 'center', paddingHorizontal: 22 }
  const card = {
    width: '82%',
    maxWidth: 300,
    backgroundColor: 'rgba(15, 17, 23, 0.94)',
    borderColor: 'rgba(255, 255, 255, 0.16)',
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 16,
  }

  const chooserModal = React.createElement(
    RN.Modal,
    { transparent: true, animationType: 'fade', visible: visible && mode === 'chooser', onRequestClose: closeOverlay },
    React.createElement(
      RN.View,
      { style: backdrop },
      React.createElement(
        RN.View,
        { style: card },
        React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 16, fontWeight: '700', textAlign: 'center' } }, 'Send Voice Message'),
        React.createElement(RN.Text, { style: { color: '#949ba4', fontSize: 12, textAlign: 'center', marginTop: 2, marginBottom: 14 } }, 'Choose a file to convert'),
        optionButton('Video (Gallery)', videoIcon(), chooseVideo, busy),
        optionButton('Audio / Voice File', micIcon(), chooseAudio, busy),
        busy
          ? React.createElement(RN.ActivityIndicator, { color: '#b9c1d0', style: { marginTop: 16 } })
          : null,
        React.createElement(
          RN.Pressable,
          { onPress: closeOverlay, disabled: busy, style: { alignItems: 'center', marginTop: 4, paddingVertical: 6 } },
          React.createElement(RN.Text, { style: { color: '#949ba4', fontSize: 13, fontWeight: '600' } }, 'Cancel'),
        ),
      ),
    ),
  )

  const waveform = preview ? base64ToUint8Array(preview.waveform) : new Uint8Array(0)
  const progress = preview?.durationSecs > 0 ? Math.min(1, currentPosMs / (preview.durationSecs * 1000)) : 0
  const bars = Array.from({ length: 28 }, (_unused, index) => {
    const sourceIndex = Math.floor(index * (waveform.length || 1) / 28)
    const magnitude = waveform.length ? waveform[sourceIndex] : 90
    const height = Math.max(5, Math.min(31, Math.round((magnitude / 255) * 31)))
    const isPlayed = (currentPosMs > 0 || isPlaying) && index < Math.floor(progress * 28)
    return React.createElement(RN.View, {
      key: `wave-${index}`,
      style: { width: 2.5, height: Math.min(18, height), borderRadius: 3, backgroundColor: isPlayed ? '#ffffff' : 'rgba(255, 255, 255, 0.30)', marginHorizontal: 1 },
    })
  })

  const previewModal = React.createElement(
    RN.Modal,
    { transparent: true, animationType: 'fade', visible: visible && mode === 'preview' && !!preview, onRequestClose: discardPreview },
    React.createElement(
      RN.View,
      { style: { flex: 1, backgroundColor: 'rgba(0,0,0,0.25)', justifyContent: 'flex-end', paddingHorizontal: 14, paddingBottom: 24 } },
      React.createElement(
        RN.View,
        {
          style: {
            marginHorizontal: 12,
            marginBottom: 14,
            borderRadius: 24,
            backgroundColor: 'rgba(15, 17, 23, 0.94)',
            borderColor: 'rgba(255, 255, 255, 0.16)',
            borderWidth: 1,
            paddingHorizontal: 10,
            paddingVertical: 8,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
          },
        },
        React.createElement(
          RN.Pressable,
          {
            onPress: discardPreview,
            disabled: busy,
            style: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255, 255, 255, 0.12)', borderColor: 'rgba(255, 255, 255, 0.24)', borderWidth: 1 },
          },
          crossIcon(),
        ),
        React.createElement(
          RN.Pressable,
          {
            onPress: togglePreview,
            disabled: busy,
            style: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255, 255, 255, 0.12)', borderColor: 'rgba(255, 255, 255, 0.24)', borderWidth: 1 },
          },
          isPlaying ? pauseIcon() : playIcon(),
        ),
        React.createElement(
          RN.View,
          { style: { flex: 1, minWidth: 0, justifyContent: 'center' } },
          React.createElement(RN.Text, { numberOfLines: 1, ellipsizeMode: 'middle', style: { color: '#aeb4c0', fontSize: 11, marginBottom: 5 } }, preview?.displayName || 'voice-message.ogg'),
          React.createElement(
            RN.View,
            { style: { flexDirection: 'row', alignItems: 'center', minWidth: 0 } },
            React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 13, fontWeight: '700', marginRight: 7, fontVariant: ['tabular-nums'] } }, formatDuration(currentPosMs > 0 || isPlaying ? Math.floor(currentPosMs / 1000) : preview?.durationSecs)),
            React.createElement(
      RN.Pressable,
      {
        onLayout: (event: any) => setWaveformWidth(Math.max(1, Number(event?.nativeEvent?.layout?.width) || 1)),
        onPress: (event: any) => {
          if (!preview?.path || waveformWidth <= 0) return
          const locationX = Number(event?.nativeEvent?.locationX) || 0
          const ratio = Math.max(0, Math.min(1, locationX / waveformWidth))
          const targetMs = Math.floor(ratio * (preview.durationSecs * 1000))
          setCurrentPosMs(targetMs)
          pausedPosMsRef.current = targetMs
          void callNativeMethod('com.lifawaz.videovoicemessage.seekPreview', [String(targetMs)]).catch(() => {})
        },
        style: { flex: 1, height: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
      },
      ...bars,
    ),
          ),
        ),
        React.createElement(
          RN.Pressable,
          {
            onPress: sendPreview,
            disabled: busy,
            style: { width: 38, height: 38, borderRadius: 12, backgroundColor: '#5865F2', alignItems: 'center', justifyContent: 'center', opacity: busy ? 0.6 : 1 },
          },
          busy
            ? React.createElement(RN.ActivityIndicator, { color: '#ffffff' })
            : sendIcon(),
        ),
      ),
    ),
  )

  return React.createElement(RN.View, null, chooserModal, previewModal)
}

function wrapWithChatButton(tree: any, React: any, RN: any, storage: any) {
  try {
    const Pressable = RN.Pressable || RN.TouchableOpacity
    const { View, Text } = RN
    if (!View) return tree
    const showButton = getSettings(storage).showChatButton !== false && !!Pressable && !!Text

    const iconEl = React.createElement(RN.View, { style: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' } },
      React.createElement(RN.View, { style: { width: 13, height: 10, borderRadius: 2.5, backgroundColor: '#b5bac1' } }),
      React.createElement(RN.View, { style: { width: 0, height: 0, marginLeft: 1.5, borderTopWidth: 3.5, borderBottomWidth: 3.5, borderRightWidth: 5, borderTopColor: 'transparent', borderBottomColor: 'transparent', borderRightColor: '#b5bac1' } }),
    )

    const btn = showButton ? React.createElement(
      Pressable,
      {
        key: 'lifawaz-videovm-btn',
        hitSlop: { top: 8, bottom: 8, left: 6, right: 6 },
        accessibilityLabel: 'Send Video Voice Message',
        onPress: () => pickAndSendVideoVoiceMessage(undefined, storage),
        style: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', marginRight: 2, backgroundColor: 'transparent' },
      },
      iconEl,
    ) : null

    return React.createElement(
      View,
      { key: 'lifawaz-videovm-wrap', style: { flexDirection: 'row', alignItems: 'center' } },
      React.createElement(VoiceVmOverlay, { key: 'lifawaz-videovm-overlay', storage }),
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
    description: 'Convert a video to OGG/Opus and send as a real voice message',
    displayDescription: 'Convert a video to OGG/Opus and send as a real voice message',
    untranslatedDescription: 'Convert a video to OGG/Opus and send as a real voice message',
    options: [],
    execute: (_args: any, ctx: any) => {
      if (!getSettings(jsonStorage).enableCommand) {
        showToast('CMDOFF', '/videovoicemessage is disabled in settings')
        return
      }
      pickAndSendVideoVoiceMessage(ctx?.channel?.id || '', jsonStorage)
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
          React.createElement(RN.Switch, { value: state.showChatButton !== false, onValueChange: (v: boolean) => setFlag('showChatButton', v) }),
        ),
        React.createElement(
          RN.View,
          { style: { padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' } },
          React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '600' } }, 'Enable /videovoicemessage'),
          React.createElement(RN.Switch, { value: state.enableCommand !== false, onValueChange: (v: boolean) => setFlag('enableCommand', v) }),
        ),
        React.createElement(
          RN.View,
          { style: { padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' } },
          React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '600' } }, 'Confirm Before Sending'),
          React.createElement(RN.Switch, { value: state.confirmSend !== false, onValueChange: (v: boolean) => setFlag('confirmSend', v) }),
        ),
      ),
      React.createElement(
        RN.Pressable,
        { onPress: () => pickAndSendVideoVoiceMessage(undefined, storage), style: { backgroundColor: '#5865f2', paddingVertical: 12, borderRadius: 12, alignItems: 'center' } },
        React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '700' } }, 'Pick Video & Send Voice Message'),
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

    VideoIconComp = null
    cleanup(getModules(withProps('getVoiceChannelId', 'getChannelId'), (m: any) => { SelectedChannelStore = m }, { max: 1 }))
    cleanup(getModules(withProps('get', 'post', 'patch', 'del'), (m: any) => { RestAPI = m }, { max: 1 }))
    cleanup(getModules(withProps('getPendingReply'), (m: any) => { PendingReplyStore = m }, { max: 1 }))
    cleanup(getModules(withProps('dispatch', 'subscribe'), (m: any) => { FluxDispatcher = m }, { max: 1 }))

    const RN = valenced.react?.ReactNative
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
        cleanup(after(mod, 'type', (tree: any) => wrapWithChatButton(tree, valenced.react.React, RN, jsonStorage)))
      }, { max: 1 }))
      cleanup(getModules(withMemo('ChatInputSendButton'), (mod: any) => {
        if (!mod?.type) return
        cleanup(after(mod, 'type', (tree: any) => (rightActionsHooked ? tree : wrapWithChatButton(tree, valenced.react.React, RN, jsonStorage))))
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
    openVoiceVmOverlay = null
    rightActionsHooked = false
    VideoIconComp = null
    if (Array.isArray(builtInCommandsRef)) {
      for (const id of registeredCommandIds) {
        const idx = builtInCommandsRef.findIndex(c => c?.id === id)
        if (idx >= 0) builtInCommandsRef.splice(idx, 1)
      }
    }
    registeredCommandIds = []
    builtInCommandsRef = null
    void callNativeMethod('com.lifawaz.videovoicemessage.stopPreview', []).catch(() => {})
  },
  SettingsComponent,
})
