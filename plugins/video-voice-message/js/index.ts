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
let activeStorage: any = null
let builtInCommandsRef: any[] | null = null
let registeredCommandIds: string[] = []
let rightActionsHooked = false
let isSending = false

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

async function sendPickedVoiceFile(media: any, targetChannelId: string, storage: any) {
  if (!media?.path) return
  const RN = valenced.react?.ReactNative
  const Alert = RN?.Alert
  const beginSend = async () => {
    if (isSending) {
      showToast('BUSY', 'Already converting a file...')
      return
    }
    isSending = true
    try {
      showToast('CONV', 'Converting to real OGG voice message...')
      const rawRes = await callNativeMethod('com.lifawaz.videovoicemessage.convertToOgg', [
        media.path,
      ])
      const parsed = JSON.parse(String(rawRes || '{}'))
      if (!parsed.ok || !parsed.path) {
        throw new Error(parsed.error || 'Native OGG conversion failed')
      }

      const bytes = await readBytes(parsed.path)
      if (!bytes.length) throw new Error('Converted OGG file is empty')

      const slotRes = await RestAPI.post({
        url: `/channels/${targetChannelId}/attachments`,
        body: {
          files: [{ filename: 'voice-message.ogg', file_size: bytes.length, id: '0' }],
        },
      })
      const slotBody = slotRes?.body || slotRes
      const slot = slotBody?.attachments?.[0]
      if (!slot?.upload_url || !slot?.upload_filename) {
        throw new Error('Failed to get upload URL')
      }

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
        attachments: [
          {
            id: '0',
            filename: 'voice-message.ogg',
            uploaded_filename: slot.upload_filename,
            duration_secs: parsed.durationSecs || 5,
            waveform: parsed.waveform || 'AEtWPyUaGA4OEAcA',
          },
        ],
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
      showToast('SENT', 'Voice message sent!')
    } catch (err: any) {
      if (err?.code !== 'E_PICKER_CANCELLED') {
        showToast('ERR', String(err?.message || 'Failed to send voice message'))
      }
    } finally {
      isSending = false
    }
  }

  if (getSettings(storage).confirmSend !== false && Alert?.alert) {
    Alert.alert('Send Voice Message?', 'File: ' + media.displayName, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Send', onPress: () => { void beginSend() } },
    ])
  } else {
    await beginSend()
  }
}

async function pickAndSendVideoVoiceMessage(channelIdOverride?: string, storage: any = activeStorage) {
  if (isSending) {
    showToast('BUSY', 'Already converting a file...')
    return
  }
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

  const RN = valenced.react?.ReactNative
  const Alert = RN?.Alert
  const videoPicker = getPicker()
  if (!Alert?.alert) {
    showToast('NOALERT', 'Native alert is not available')
    return
  }

  Alert.alert('Choose a File', 'Select the type of file to send', [
    {
      text: 'Video (Gallery)',
      onPress: async () => {
        try {
          if (!videoPicker?.openPicker) throw new Error('Video picker not available')
          const picked = await videoPicker.openPicker({ mediaType: 'video', multiple: false })
          if (!picked?.path) return
          await sendPickedVoiceFile({
            path: String(picked.path),
            displayName: String(picked.filename || picked.path.split('/').pop() || 'video'),
          }, targetChannelId, storage)
        } catch (err: any) {
          if (err?.code !== 'E_PICKER_CANCELLED') {
            showToast('ERR', String(err?.message || 'Failed to pick video'))
          }
        }
      },
    },
    {
      text: 'Audio / Voice File',
      onPress: async () => {
        try {
          const picked = await pickAudioOrVoiceFile(RN)
          if (!picked) return
          await sendPickedVoiceFile(picked, targetChannelId, storage)
        } catch (err: any) {
          if (err?.code !== 'E_PICKER_CANCELLED' && err?.code !== 'DOCUMENT_PICKER_CANCELED') {
            showToast('ERR', String(err?.message || 'Failed to pick audio file'))
          }
        }
      },
    },
    { text: 'Cancel', style: 'cancel' },
  ])
}

function wrapWithChatButton(tree: any, React: any, RN: any, storage: any) {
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
        onPress: () => pickAndSendVideoVoiceMessage(undefined, storage),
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
          React.createElement(RN.Text, { style: { color: '#ffffff', fontSize: 15, fontWeight: '600' } }, 'Confirm Before Sending'),
          React.createElement(RN.Switch, {
            value: state.confirmSend !== false,
            onValueChange: (v: boolean) => setFlag('confirmSend', v),
          }),
        ),
      ),
      React.createElement(
        RN.Pressable,
        {
          onPress: () => pickAndSendVideoVoiceMessage(undefined, storage),
          style: { backgroundColor: '#5865f2', paddingVertical: 12, borderRadius: 12, alignItems: 'center' },
        },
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
    const React = valenced.react.React
    const RN = valenced.react.ReactNative

    try {
      const lookupIcon = valenced.discord?.utils?.lookupGeneratedIconComponent
      if (lookupIcon) VideoIconComp = lookupIcon('VideoIcon') || lookupIcon('FilmIcon') || lookupIcon('MicrophoneIcon')
    } catch {}

    cleanup(getModules(withProps('getVoiceChannelId', 'getChannelId'), (m: any) => { SelectedChannelStore = m }, { max: 1 }))
    cleanup(getModules(withProps('get', 'post', 'patch', 'del'), (m: any) => { RestAPI = m }, { max: 1 }))
    cleanup(getModules(withProps('getPendingReply'), (m: any) => { PendingReplyStore = m }, { max: 1 }))
    cleanup(getModules(withProps('dispatch', 'subscribe'), (m: any) => { FluxDispatcher = m }, { max: 1 }))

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
        cleanup(after(mod, 'type', (tree: any) => wrapWithChatButton(tree, React, RN, jsonStorage)))
      }, { max: 1 }))
      cleanup(getModules(withMemo('ChatInputSendButton'), (mod: any) => {
        if (!mod?.type) return
        cleanup(after(mod, 'type', (tree: any) => (rightActionsHooked ? tree : wrapWithChatButton(tree, React, RN, jsonStorage))))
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
    VideoIconComp = null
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
