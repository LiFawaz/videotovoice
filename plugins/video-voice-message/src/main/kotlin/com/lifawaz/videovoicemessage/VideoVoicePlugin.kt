@file:JvmName("VideoVoicePlugin")

package com.lifawaz.videovoicemessage

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import android.os.Build
import android.util.Base64
import app.valenced.bridge.asDelegate
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

private val playerLock = Any()
private var previewPath: String? = null
private var previewPlayer: android.media.MediaPlayer? = null

private fun stopPreviewController() {
    synchronized(playerLock) {
        val player = previewPlayer
        previewPlayer = null
        previewPath = null
        if (player != null) {
            try { if (player.isPlaying) player.stop() } catch (_: Throwable) {}
            try { player.reset() } catch (_: Throwable) {}
            try { player.release() } catch (_: Throwable) {}
        }
    }
}

@Suppress("UNUSED")
val videoVoicePlugin = plugin {
    start {
        registerNativeMethod("${manifest.id}.convertToOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val inputPath: String by args.string()
            try {
                val outFile = File(appInfo.dataDir, "cache/videovm_${System.currentTimeMillis()}.ogg")
                outFile.parentFile?.mkdirs()
                val result = convertVideoToOggOpus(inputPath, outFile)
                JSONObject().apply {
                    put("ok", true)
                    put("path", outFile.absolutePath)
                    put("durationSecs", result.durationSecs)
                    put("waveform", result.waveformBase64)
                }.toString()
            } catch (e: Throwable) {
                JSONObject().apply {
                    put("ok", false)
                    put("error", e.message ?: e.javaClass.simpleName)
                }.toString()
            }
        }

        registerNativeMethod("${manifest.id}.playPreview") { rawArgs ->
            val args = rawArgs.asDelegate()
            val path: String by args.string()
            synchronized(playerLock) {
                val current = previewPlayer
                if (current != null && previewPath == path) {
                    current.start()
                    "playing"
                } else {
                    stopPreviewController()
                    val player = android.media.MediaPlayer()
                    try {
                        player.setDataSource(path)
                        player.prepare()
                        player.setOnCompletionListener {
                            synchronized(playerLock) {
                                try { it.seekTo(0) } catch (_: Throwable) {}
                            }
                        }
                        previewPlayer = player
                        previewPath = path
                        player.start()
                        "playing"
                    } catch (e: Throwable) {
                        try { player.release() } catch (_: Throwable) {}
                        previewPlayer = null
                        previewPath = null
                        throw e
                    }
                }
            }
        }

        registerNativeMethod("${manifest.id}.pausePreview") {
            synchronized(playerLock) {
                try {
                    if (previewPlayer?.isPlaying == true) {
                        previewPlayer?.pause()
                    }
                } catch (_: Throwable) {}
                "paused"
            }
        }

        registerNativeMethod("${manifest.id}.seekPreview") { rawArgs ->
            val args = rawArgs.asDelegate()
            val positionValue: String by args.string()
            val posMs = positionValue.toIntOrNull() ?: 0
            synchronized(playerLock) {
                var player = previewPlayer
                if (player == null && previewPath != null) {
                    player = android.media.MediaPlayer()
                    try {
                        player.setDataSource(previewPath!!)
                        player.prepare()
                        player.setOnCompletionListener {
                            synchronized(playerLock) {
                                try { it.seekTo(0) } catch (_: Throwable) {}
                            }
                        }
                        previewPlayer = player
                    } catch (e: Throwable) {
                        try { player.release() } catch (_: Throwable) {}
                        throw e
                    }
                }
                if (player != null) {
                    try {
                        player.seekTo(posMs.coerceIn(0, player.duration.coerceAtLeast(0)))
                    } catch (_: Throwable) {}
                }
                "seeked"
            }
        }

        registerNativeMethod("${manifest.id}.stopPreview") {
            stopPreviewController()
            "stopped"
        }

        registerNativeMethod("${manifest.id}.getPreviewState") {
            synchronized(playerLock) {
                try {
                    val player = previewPlayer
                    JSONObject().apply {
                        put("playing", player?.isPlaying == true)
                        put("positionMs", if (player != null) max(0, player.currentPosition) else 0)
                        put("durationMs", if (player != null) max(0, player.duration) else 0)
                    }.toString()
                } catch (_: Throwable) {
                    JSONObject().apply {
                        put("playing", false)
                        put("positionMs", 0)
                        put("durationMs", 0)
                    }.toString()
                }
            }
        }

        registerNativeMethod("${manifest.id}.isPreviewPlaying") {
            synchronized(playerLock) {
                try {
                    previewPlayer?.isPlaying == true
                } catch (_: Throwable) {
                    false
                }
            }.toString()
        }
    }

    stop {
        stopPreviewController()
    }
}

private data class ConvertResult(
    val durationSecs: Double,
    val waveformBase64: String
)

private fun convertVideoToOggOpus(inputUriOrPath: String, outFile: File): ConvertResult {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        throw IllegalStateException("Android 10+ (API 29+) is required for native OGG/Opus muxing")
    }

    val cleanPath = if (inputUriOrPath.startsWith("file://")) {
        Uri.parse(inputUriOrPath).path ?: inputUriOrPath.removePrefix("file://")
    } else {
        inputUriOrPath
    }

    val extractor = MediaExtractor()
    var decoder: MediaCodec? = null
    var encoder: MediaCodec? = null
    var muxer: MediaMuxer? = null
    var tempInputFile: File? = null

    try {
        if (inputUriOrPath.startsWith("content://")) {
            val application = Class.forName("android.app.ActivityThread")
                .getMethod("currentApplication")
                .invoke(null) as? android.app.Application
                ?: throw IllegalStateException("Unable to access Android application")
            val cacheDir = File(application.applicationInfo.dataDir, "cache")
            if (!cacheDir.exists() && !cacheDir.mkdirs()) {
                throw IllegalStateException("Unable to create cache directory")
            }
            tempInputFile = File.createTempFile("videovm_input_", ".tmp", cacheDir)
            val inputStream = application.contentResolver.openInputStream(Uri.parse(inputUriOrPath))
                ?: throw IllegalStateException("Unable to open selected content URI")
            inputStream.use { source ->
                FileOutputStream(tempInputFile!!).use { destination ->
                    source.copyTo(destination)
                }
            }
            extractor.setDataSource(tempInputFile!!.absolutePath)
        } else {
            extractor.setDataSource(cleanPath)
        }

        var audioTrackIndex = -1
        var inputFormat: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
            val fmt = extractor.getTrackFormat(i)
            val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
            if (mime.startsWith("audio/")) {
                audioTrackIndex = i
                inputFormat = fmt
                break
            }
        }

        if (audioTrackIndex < 0 || inputFormat == null) {
            throw IllegalStateException("No audio track found in selected file")
        }

        extractor.selectTrack(audioTrackIndex)
        val inputMime = inputFormat.getString(MediaFormat.KEY_MIME)!!
        var inSampleRate = if (inputFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
            inputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        } else 44100
        var inChannels = if (inputFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
            inputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        } else 2
        val targetSampleRate = 48000
        val targetChannels = if (inChannels >= 2) 2 else 1

        decoder = MediaCodec.createDecoderByType(inputMime)
        decoder.configure(inputFormat, null, null, 0)
        decoder.start()

        val encFormat = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, targetSampleRate, targetChannels).apply {
            setInteger(MediaFormat.KEY_BIT_RATE, 48000)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
        }
        encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
        encoder.configure(encFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        encoder.start()

        muxer = MediaMuxer(outFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_OGG)
        var muxerTrack = -1
        var muxerStarted = false

        val decInfo = MediaCodec.BufferInfo()
        val encInfo = MediaCodec.BufferInfo()
        var extractorDone = false
        var decoderDone = false
        var encoderDone = false
        var totalSamplesOut = 0L

        val waveformBuckets = DoubleArray(64)
        val waveformCounts = IntArray(64)
        val estDurationUs = if (inputFormat.containsKey(MediaFormat.KEY_DURATION)) {
            max(1_000_000L, inputFormat.getLong(MediaFormat.KEY_DURATION))
        } else 60_000_000L

        val timeoutUs = 10_000L

        while (!encoderDone) {
            if (!extractorDone) {
                val inIdx = decoder.dequeueInputBuffer(timeoutUs)
                if (inIdx >= 0) {
                    val buf = decoder.getInputBuffer(inIdx)!!
                    val size = extractor.readSampleData(buf, 0)
                    if (size < 0) {
                        decoder.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        extractorDone = true
                    } else {
                        decoder.queueInputBuffer(inIdx, 0, size, extractor.sampleTime, 0)
                        extractor.advance()
                    }
                }
            }

            if (!decoderDone) {
                val outIdx = decoder.dequeueOutputBuffer(decInfo, timeoutUs)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val outFmt = decoder.outputFormat
                    if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        inSampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        inChannels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    }
                } else if (outIdx >= 0) {
                    val decBuf = decoder.getOutputBuffer(outIdx)!!
                    val isEos = (decInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0

                    if (decInfo.size > 0) {
                        decBuf.position(decInfo.offset)
                        decBuf.limit(decInfo.offset + decInfo.size)
                        val pcmBytes = ByteArray(decInfo.size)
                        decBuf.get(pcmBytes)

                        val resampled = resamplePcm16(pcmBytes, inSampleRate, inChannels, targetSampleRate, targetChannels)

                        val bucket = min(63, max(0, ((decInfo.presentationTimeUs.toDouble() / estDurationUs.toDouble()) * 64.0).toInt()))
                        val sCount = resampled.size / 2
                        if (sCount > 0) {
                            var sumAbs = 0.0
                            val sb = ByteBuffer.wrap(resampled).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                            for (k in 0 until sCount) {
                                sumAbs += abs(sb.get(k).toInt())
                            }
                            waveformBuckets[bucket] += (sumAbs / sCount)
                            waveformCounts[bucket]++
                        }

                        var offset = 0
                        while (offset < resampled.size) {
                            val encInIdx = encoder.dequeueInputBuffer(timeoutUs)
                            if (encInIdx >= 0) {
                                val encInBuf = encoder.getInputBuffer(encInIdx)!!
                                encInBuf.clear()
                                val chunk = min(encInBuf.remaining(), resampled.size - offset)
                                encInBuf.put(resampled, offset, chunk)
                                val ptsUs = (totalSamplesOut * 1_000_000L) / targetSampleRate
                                totalSamplesOut += (chunk / (2 * targetChannels))
                                encoder.queueInputBuffer(encInIdx, 0, chunk, ptsUs, 0)
                                offset += chunk
                            } else {
                                drainEncoder(encoder, encInfo, muxer, { track ->
                                    muxerTrack = track
                                    muxerStarted = true
                                }, { muxerStarted }, { muxerTrack }, { encoderDone = true })
                            }
                        }
                    }

                    decoder.releaseOutputBuffer(outIdx, false)
                    if (isEos) {
                        decoderDone = true
                        while (true) {
                            val encInIdx = encoder.dequeueInputBuffer(timeoutUs)
                            if (encInIdx >= 0) {
                                val ptsUs = (totalSamplesOut * 1_000_000L) / targetSampleRate
                                encoder.queueInputBuffer(encInIdx, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                break
                            }
                            drainEncoder(encoder, encInfo, muxer, { track ->
                                muxerTrack = track
                                muxerStarted = true
                            }, { muxerStarted }, { muxerTrack }, { encoderDone = true })
                        }
                    }
                }
            }

            drainEncoder(encoder, encInfo, muxer, { track ->
                muxerTrack = track
                muxerStarted = true
            }, { muxerStarted }, { muxerTrack }, { encoderDone = true })
        }

        val durSecs = max(1.0, min(1200.0, ((totalSamplesOut.toDouble() / targetSampleRate.toDouble()) * 100.0).roundToInt() / 100.0))
        val wfBytes = ByteArray(64)
        for (i in 0 until 64) {
            val avg = if (waveformCounts[i] > 0) waveformBuckets[i] / waveformCounts[i] else 2000.0
            val norm = ((avg / 12000.0) * 235.0).toInt() + 20
            wfBytes[i] = min(255, max(20, norm)).toByte()
        }
        val wfB64 = Base64.encodeToString(wfBytes, Base64.NO_WRAP)

        return ConvertResult(durSecs, wfB64)
    } finally {
        try { decoder?.stop(); decoder?.release() } catch (_: Throwable) {}
        try { encoder?.stop(); encoder?.release() } catch (_: Throwable) {}
        try { muxer?.stop(); muxer?.release() } catch (_: Throwable) {}
        try { extractor.release() } catch (_: Throwable) {}
        try { tempInputFile?.delete() } catch (_: Throwable) {}
    }
}

private inline fun drainEncoder(
    encoder: MediaCodec,
    encInfo: MediaCodec.BufferInfo,
    muxer: MediaMuxer,
    onStart: (Int) -> Unit,
    isStarted: () -> Boolean,
    getTrack: () -> Int,
    onEos: () -> Unit
) {
    while (true) {
        val outIdx = encoder.dequeueOutputBuffer(encInfo, 2_000L)
        if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            if (!isStarted()) {
                val track = muxer.addTrack(encoder.outputFormat)
                muxer.start()
                onStart(track)
            }
        } else if (outIdx >= 0) {
            val outBuf = encoder.getOutputBuffer(outIdx)!!
            if ((encInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                encInfo.size = 0
            }
            if (encInfo.size > 0 && isStarted()) {
                outBuf.position(encInfo.offset)
                outBuf.limit(encInfo.offset + encInfo.size)
                muxer.writeSampleData(getTrack(), outBuf, encInfo)
            }
            val eos = (encInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
            encoder.releaseOutputBuffer(outIdx, false)
            if (eos) {
                onEos()
                break
            }
        } else {
            break
        }
    }
}

private fun resamplePcm16(
    inputBytes: ByteArray,
    inRate: Int,
    inChannels: Int,
    outRate: Int,
    outChannels: Int
): ByteArray {
    val inFrames = inputBytes.size / (2 * max(1, inChannels))
    if (inFrames <= 0) return ByteArray(0)
    if (inRate == outRate && inChannels == outChannels) return inputBytes

    val inShorts = ShortArray(inFrames * inChannels)
    ByteBuffer.wrap(inputBytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(inShorts)

    val outFrames = max(1, ((inFrames.toLong() * outRate) / max(1, inRate)).toInt())
    val outBytes = ByteArray(outFrames * outChannels * 2)
    val outBuf = ByteBuffer.wrap(outBytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()

    val ratio = inFrames.toDouble() / outFrames.toDouble()
    for (f in 0 until outFrames) {
        val srcPos = min((inFrames - 1).toDouble(), f * ratio)
        val idx0 = srcPos.toInt()
        val idx1 = min(inFrames - 1, idx0 + 1)
        val frac = srcPos - idx0
        for (c in 0 until outChannels) {
            val srcC = min(inChannels - 1, c)
            val s0 = inShorts[idx0 * inChannels + srcC].toDouble()
            val s1 = inShorts[idx1 * inChannels + srcC].toDouble()
            val sample = (s0 + (s1 - s0) * frac).roundToInt().coerceIn(-32768, 32767).toShort()
            outBuf.put(f * outChannels + c, sample)
        }
    }
    return outBytes
}
