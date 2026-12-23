@file:JvmName("VideoVoicePlugin")

package com.lifawaz.videovoicemessage

import android.app.Application
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Process
import android.util.Base64
import app.valenced.bridge.asDelegate
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt
import kotlin.math.pow
import kotlin.math.log10

private val playerLock = Any()
private var previewPlayer: MediaPlayer? = null
private var previewPath: String? = null
private var pendingSeekMs: Int = 0

private val workerPool = Executors.newFixedThreadPool(2)
private val jobSeq = AtomicLong(0L)
private val jobs = ConcurrentHashMap<String, String>()
private val cancelledJobs = ConcurrentHashMap.newKeySet<String>()

private class CancelledException : RuntimeException("Cancelled")

private fun releasePlayer() {
    synchronized(playerLock) {
        try {
            previewPlayer?.stop()
        } catch (_: Throwable) {}
        try {
            previewPlayer?.release()
        } catch (_: Throwable) {}
        previewPlayer = null
        previewPath = null
        pendingSeekMs = 0
    }
}

@Suppress("UNUSED")
val videoVoicePlugin = plugin {
    start {
        registerNativeMethod("${manifest.id}.startConvertToOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val inputPath: String by args.string()
            val jobId = "conv_${jobSeq.incrementAndGet()}"
            jobs[jobId] = JSONObject().put("status", "running").put("progress", 0).toString()

            val cacheDir = File(appInfo.dataDir, "cache")
            workerPool.execute {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
                } catch (_: Throwable) {}
                cleanupOldTempFiles(cacheDir)
                val outFile = File(cacheDir, "videovm_${System.currentTimeMillis()}_${jobSeq.get()}.ogg")
                try {
                    cacheDir.mkdirs()
                    var lastReportedPct = -1
                    val result = convertMediaToOggOpus(inputPath, outFile, cacheDir, jobId) { pct ->
                        if (pct != lastReportedPct && !cancelledJobs.contains(jobId)) {
                            lastReportedPct = pct
                            jobs[jobId] = JSONObject()
                                .put("status", "running")
                                .put("progress", pct)
                                .toString()
                        }
                    }
                    if (cancelledJobs.remove(jobId)) {
                        try { outFile.delete() } catch (_: Throwable) {}
                        jobs[jobId] = JSONObject().apply {
                            put("status", "cancelled")
                            put("ok", false)
                            put("error", "Cancelled")
                        }.toString()
                    } else {
                        jobs[jobId] = JSONObject().apply {
                            put("status", "done")
                            put("ok", true)
                            put("progress", 100)
                            put("path", outFile.absolutePath)
                            put("fileSize", outFile.length())
                            put("durationSecs", result.durationSecs)
                            put("waveform", result.waveformBase64)
                        }.toString()
                    }
                } catch (_: CancelledException) {
                    cancelledJobs.remove(jobId)
                    try { outFile.delete() } catch (_: Throwable) {}
                    jobs[jobId] = JSONObject().apply {
                        put("status", "cancelled")
                        put("ok", false)
                        put("error", "Cancelled")
                    }.toString()
                } catch (e: Throwable) {
                    cancelledJobs.remove(jobId)
                    try { outFile.delete() } catch (_: Throwable) {}
                    jobs[jobId] = JSONObject().apply {
                        put("status", "error")
                        put("ok", false)
                        put("error", e.message ?: e.javaClass.simpleName)
                    }.toString()
                }
            }

            JSONObject().apply {
                put("ok", true)
                put("jobId", jobId)
            }.toString()
        }

        registerNativeMethod("${manifest.id}.pollConvertToOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val jobId: String by args.string()
            pollJob(jobId)
        }

        registerNativeMethod("${manifest.id}.cancelConvertToOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val jobId: String by args.string()
            cancelledJobs.add(jobId)
            JSONObject().apply {
                put("ok", true)
                put("jobId", jobId)
            }.toString()
        }

        registerNativeMethod("${manifest.id}.startUploadOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val filePath: String by args.string()
            val uploadUrl: String by args.string()
            val jobId = "up_${jobSeq.incrementAndGet()}"
            jobs[jobId] = JSONObject().put("status", "running").put("progress", 0).toString()

            workerPool.execute {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
                } catch (_: Throwable) {}
                val file = File(filePath)
                var conn: HttpURLConnection? = null
                try {
                    if (!file.exists() || file.length() <= 0L) {
                        throw IllegalStateException("Converted OGG file is missing or empty")
                    }
                    val totalBytes = file.length()
                    conn = (URL(uploadUrl).openConnection() as HttpURLConnection).apply {
                        requestMethod = "PUT"
                        doOutput = true
                        connectTimeout = 20_000
                        readTimeout = 120_000
                        setRequestProperty("Content-Type", "audio/ogg")
                        setFixedLengthStreamingMode(totalBytes)
                    }
                    var sentBytes = 0L
                    var lastPct = -1
                    FileInputStream(file).use { fis ->
                        conn.outputStream.use { os ->
                            val buf = ByteArray(65536)
                            while (true) {
                                val read = fis.read(buf)
                                if (read <= 0) break
                                os.write(buf, 0, read)
                                sentBytes += read
                                val pct = min(99, max(0, ((sentBytes * 100L) / max(1L, totalBytes)).toInt()))
                                if (pct != lastPct) {
                                    lastPct = pct
                                    jobs[jobId] = JSONObject()
                                        .put("status", "running")
                                        .put("progress", pct)
                                        .toString()
                                }
                            }
                            os.flush()
                        }
                    }
                    val code = conn.responseCode
                    if (code !in 200..299) {
                        throw IllegalStateException("Upload failed ($code)")
                    }
                    try { file.delete() } catch (_: Throwable) {}
                    jobs[jobId] = JSONObject().apply {
                        put("status", "done")
                        put("ok", true)
                        put("progress", 100)
                        put("httpStatus", code)
                    }.toString()
                } catch (e: Throwable) {
                    jobs[jobId] = JSONObject().apply {
                        put("status", "error")
                        put("ok", false)
                        put("error", e.message ?: e.javaClass.simpleName)
                    }.toString()
                } finally {
                    try { conn?.disconnect() } catch (_: Throwable) {}
                }
            }

            JSONObject().apply {
                put("ok", true)
                put("jobId", jobId)
            }.toString()
        }

        registerNativeMethod("${manifest.id}.pollUploadOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val jobId: String by args.string()
            pollJob(jobId)
        }

        registerNativeMethod("${manifest.id}.convertToOgg") { rawArgs ->
            val args = rawArgs.asDelegate()
            val inputPath: String by args.string()
            val cacheDir = File(appInfo.dataDir, "cache")
            val outFile = File(cacheDir, "videovm_${System.currentTimeMillis()}.ogg")
            try {
                cacheDir.mkdirs()
                val result = convertMediaToOggOpus(inputPath, outFile, cacheDir, null) {}
                JSONObject().apply {
                    put("ok", true)
                    put("path", outFile.absolutePath)
                    put("fileSize", outFile.length())
                    put("durationSecs", result.durationSecs)
                    put("waveform", result.waveformBase64)
                }.toString()
            } catch (e: Throwable) {
                try { outFile.delete() } catch (_: Throwable) {}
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
                try {
                    if (previewPlayer != null && previewPath == path) {
                        if (pendingSeekMs > 0) {
                            val dur = max(0, previewPlayer!!.duration)
                            previewPlayer!!.seekTo(pendingSeekMs.coerceIn(0, dur))
                            pendingSeekMs = 0
                        }
                        if (!previewPlayer!!.isPlaying) {
                            previewPlayer!!.start()
                        }
                        "playing"
                    } else {
                        try { previewPlayer?.stop() } catch (_: Throwable) {}
                        try { previewPlayer?.release() } catch (_: Throwable) {}
                        val mp = MediaPlayer()
                        mp.setDataSource(path)
                        mp.prepare()
                        if (pendingSeekMs > 0) {
                            val dur = max(0, mp.duration)
                            mp.seekTo(pendingSeekMs.coerceIn(0, dur))
                            pendingSeekMs = 0
                        }
                        mp.setOnCompletionListener { player ->
                            synchronized(playerLock) {
                                try {
                                    player.seekTo(0)
                                } catch (_: Throwable) {}
                            }
                        }
                        mp.start()
                        previewPlayer = mp
                        previewPath = path
                        "playing"
                    }
                } catch (e: Throwable) {
                    "error:${e.message ?: e.javaClass.simpleName}"
                }
            }
        }

        registerNativeMethod("${manifest.id}.pausePreview") { _ ->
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
            val posStr: String by args.string()
            val targetMs = max(0, posStr.toIntOrNull() ?: 0)
            synchronized(playerLock) {
                try {
                    val mp = previewPlayer
                    if (mp != null) {
                        val dur = max(0, mp.duration)
                        mp.seekTo(targetMs.coerceIn(0, dur))
                        pendingSeekMs = 0
                    } else {
                        pendingSeekMs = targetMs
                    }
                } catch (_: Throwable) {
                    pendingSeekMs = targetMs
                }
                "seeked"
            }
        }

        registerNativeMethod("${manifest.id}.stopPreview") { _ ->
            releasePlayer()
            "stopped"
        }

        registerNativeMethod("${manifest.id}.getPreviewState") { _ ->
            synchronized(playerLock) {
                try {
                    val mp = previewPlayer
                    val playing = mp?.isPlaying == true
                    val pos = if (mp != null) max(0, mp.currentPosition) else pendingSeekMs
                    val dur = if (mp != null) max(0, mp.duration) else 0
                    JSONObject().apply {
                        put("playing", playing)
                        put("positionMs", pos)
                        put("durationMs", dur)
                    }.toString()
                } catch (_: Throwable) {
                    "{\"playing\":false,\"positionMs\":0,\"durationMs\":0}"
                }
            }
        }
    }

    stop {
        releasePlayer()
    }
}

private fun pollJob(jobId: String): String {
    val state = jobs[jobId] ?: return JSONObject().apply {
        put("status", "error")
        put("ok", false)
        put("error", "Unknown job")
    }.toString()
    if (!state.contains("\"status\":\"running\"")) {
        jobs.remove(jobId)
    }
    return state
}

private fun cleanupOldTempFiles(cacheDir: File) {
    try {
        val cutoff = System.currentTimeMillis() - 30 * 60 * 1000L
        cacheDir.listFiles()?.forEach { f ->
            if ((f.name.startsWith("videovm_") && f.name.endsWith(".ogg") || f.name.startsWith("videovm_in_")) && f.lastModified() < cutoff) {
                try { f.delete() } catch (_: Throwable) {}
            }
        }
    } catch (_: Throwable) {}
}

private data class ConvertResult(
    val durationSecs: Double,
    val waveformBase64: String
)

private fun resolveContentUriToTemp(uriStr: String, cacheDir: File, jobId: String?): File {
    val app = Class.forName("android.app.ActivityThread")
        .getMethod("currentApplication")
        .invoke(null) as? Application
        ?: throw IllegalStateException("Cannot access Application context for content:// URI")
    val uri = Uri.parse(uriStr)
    val tempFile = File(cacheDir, "videovm_in_${System.currentTimeMillis()}.tmp")
    app.contentResolver.openInputStream(uri)?.use { input ->
        FileOutputStream(tempFile).use { output ->
            val buf = ByteArray(65536)
            while (true) {
                if (jobId != null && cancelledJobs.contains(jobId)) {
                    throw CancelledException()
                }
                val read = input.read(buf)
                if (read <= 0) break
                output.write(buf, 0, read)
            }
        }
    } ?: throw IllegalStateException("Unable to read selected file")
    return tempFile
}

private fun convertMediaToOggOpus(
    inputUriOrPath: String,
    outFile: File,
    cacheDir: File,
    jobId: String?,
    onProgress: (Int) -> Unit
): ConvertResult {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        throw IllegalStateException("Android 10+ (API 29+) is required for native OGG/Opus muxing")
    }

    var tempInputFile: File? = null
    val cleanPath = when {
        inputUriOrPath.startsWith("content://") -> {
            tempInputFile = resolveContentUriToTemp(inputUriOrPath, cacheDir, jobId)
            tempInputFile.absolutePath
        }
        inputUriOrPath.startsWith("file://") -> {
            Uri.parse(inputUriOrPath).path ?: inputUriOrPath.removePrefix("file://")
        }
        else -> inputUriOrPath
    }

    val extractor = MediaExtractor()
    var decoder: MediaCodec? = null
    var encoder: MediaCodec? = null
    var muxer: MediaMuxer? = null

    try {
        extractor.setDataSource(cleanPath)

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
        val targetChannels = 1

        decoder = MediaCodec.createDecoderByType(inputMime)
        decoder.configure(inputFormat, null, null, 0)
        decoder.start()

        val encFormat = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, targetSampleRate, targetChannels).apply {
            setInteger(MediaFormat.KEY_BIT_RATE, 32000)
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

        val frameRmsList = ArrayList<Double>(256)
        val estDurationUs = if (inputFormat.containsKey(MediaFormat.KEY_DURATION)) {
            max(1_000_000L, inputFormat.getLong(MediaFormat.KEY_DURATION))
        } else 60_000_000L

        var pcmScratch = ByteArray(16384)
        var inShortsScratch = ShortArray(8192)
        var outScratch = ByteArray(32768)

        while (!encoderDone) {
            if (jobId != null && cancelledJobs.contains(jobId)) {
                throw CancelledException()
            }

            var madeProgress = false

            if (!extractorDone) {
                val inIdx = decoder.dequeueInputBuffer(0L)
                if (inIdx >= 0) {
                    madeProgress = true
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
                val outIdx = decoder.dequeueOutputBuffer(decInfo, 0L)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    madeProgress = true
                    val outFmt = decoder.outputFormat
                    if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        inSampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        inChannels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    }
                } else if (outIdx >= 0) {
                    madeProgress = true
                    val decBuf = decoder.getOutputBuffer(outIdx)!!
                    val isEos = (decInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0

                    if (decInfo.size > 0) {
                        if (pcmScratch.size < decInfo.size) {
                            pcmScratch = ByteArray(decInfo.size)
                        }
                        decBuf.position(decInfo.offset)
                        decBuf.limit(decInfo.offset + decInfo.size)
                        decBuf.get(pcmScratch, 0, decInfo.size)

                        val inFrames = decInfo.size / (2 * max(1, inChannels))
                        val outFrames = if (inFrames <= 0) 0 else if (inSampleRate == targetSampleRate) inFrames else max(1, ((inFrames.toLong() * targetSampleRate) / max(1, inSampleRate)).toInt())
                        val resampledBytesLen = outFrames * 2

                        val feedBuf: ByteArray
                        if (inSampleRate == targetSampleRate && inChannels == 1) {
                            feedBuf = pcmScratch
                        } else {
                            if (inShortsScratch.size < inFrames * max(1, inChannels)) {
                                inShortsScratch = ShortArray(inFrames * max(1, inChannels))
                            }
                            if (outScratch.size < resampledBytesLen) {
                                outScratch = ByteArray(resampledBytesLen)
                            }
                            resampleToMonoPcm16(
                                pcmScratch,
                                decInfo.size,
                                inSampleRate,
                                max(1, inChannels),
                                targetSampleRate,
                                inShortsScratch,
                                outScratch,
                                outFrames
                            )
                            feedBuf = outScratch
                        }

                        if (outFrames > 0) {
                            val ratio = decInfo.presentationTimeUs.toDouble() / estDurationUs.toDouble()
                            val pct = min(99, max(1, (ratio * 100.0).toInt()))
                            onProgress(pct)

                            var sumSq = 0.0
                            var s = 0
                            while (s < outFrames) {
                                val bi = s * 2
                                val sample = ((feedBuf[bi + 1].toInt() shl 8) or (feedBuf[bi].toInt() and 0xFF)).toShort().toDouble()
                                val normSample = sample / 32768.0
                                sumSq += normSample * normSample
                                s++
                            }
                            val rms = sqrt(sumSq / outFrames.toDouble())
                            frameRmsList.add(rms)
                        }

                        var offset = 0
                        while (offset < resampledBytesLen) {
                            if (jobId != null && cancelledJobs.contains(jobId)) {
                                throw CancelledException()
                            }
                            val encInIdx = encoder.dequeueInputBuffer(0L)
                            if (encInIdx >= 0) {
                                val encInBuf = encoder.getInputBuffer(encInIdx)!!
                                encInBuf.clear()
                                val chunk = min(encInBuf.remaining(), resampledBytesLen - offset)
                                encInBuf.put(feedBuf, offset, chunk)
                                val ptsUs = (totalSamplesOut * 1_000_000L) / targetSampleRate
                                totalSamplesOut += (chunk / 2)
                                encoder.queueInputBuffer(encInIdx, 0, chunk, ptsUs, 0)
                                offset += chunk
                            } else {
                                drainEncoder(encoder, encInfo, muxer, { track ->
                                    muxerTrack = track
                                    muxerStarted = true
                                }, { muxerStarted }, { muxerTrack }, { encoderDone = true })
                                Thread.sleep(1L)
                            }
                        }
                    }

                    decoder.releaseOutputBuffer(outIdx, false)
                    if (isEos) {
                        decoderDone = true
                        while (true) {
                            if (jobId != null && cancelledJobs.contains(jobId)) {
                                throw CancelledException()
                            }
                            val encInIdx = encoder.dequeueInputBuffer(0L)
                            if (encInIdx >= 0) {
                                val ptsUs = (totalSamplesOut * 1_000_000L) / targetSampleRate
                                encoder.queueInputBuffer(encInIdx, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                break
                            }
                            drainEncoder(encoder, encInfo, muxer, { track ->
                                muxerTrack = track
                                muxerStarted = true
                            }, { muxerStarted }, { muxerTrack }, { encoderDone = true })
                            Thread.sleep(1L)
                        }
                    }
                }
            }

            if (drainEncoder(encoder, encInfo, muxer, { track ->
                    muxerTrack = track
                    muxerStarted = true
                }, { muxerStarted }, { muxerTrack }, { encoderDone = true })) {
                madeProgress = true
            }

            if (!madeProgress && !encoderDone) {
                Thread.sleep(1L)
            }
        }

        val durSecs = max(1.0, min(1200.0, ((totalSamplesOut.toDouble() / targetSampleRate.toDouble()) * 100.0).roundToInt() / 100.0))
        val bucketCount = min(256, max(16, (durSecs * 10.0).roundToInt()))
        val wfBytes = ByteArray(bucketCount)

        if (frameRmsList.isNotEmpty()) {
            val floorDb = -55.0
            val bucketDb = DoubleArray(bucketCount)
            val n = frameRmsList.size

            for (i in 0 until bucketCount) {
                val start = ((i.toLong() * n) / bucketCount).toInt()
                val end = max(start + 1, (((i + 1).toLong() * n) / bucketCount).toInt()).coerceAtMost(n)
                var sum = 0.0
                var count = 0
                for (j in start until end) {
                    sum += frameRmsList[j]
                    count++
                }
                val avgRms = if (count > 0) sum / count else 0.0
                bucketDb[i] = if (avgRms > 1e-7) max(floorDb, 20.0 * log10(avgRms)) else floorDb
            }

            // Use 5th–95th percentile so loud mastered MP3s and quiet clips both show clear dynamic waves
            val sorted = bucketDb.sortedArray()
            val minDb = sorted[((bucketCount - 1) * 0.05).toInt()]
            val maxDb = sorted[((bucketCount - 1) * 0.95).toInt()]
            val span = maxDb - minDb

            for (i in 0 until bucketCount) {
                val norm = if (maxDb > floorDb + 3.0 && span > 1.5) {
                    val t = ((bucketDb[i] - minDb) / span).coerceIn(0.0, 1.0)
                    0.08 + 0.92 * t.pow(1.25)
                } else {
                    ((bucketDb[i] - floorDb) / (0.0 - floorDb)).coerceIn(0.0, 1.0)
                }
                wfBytes[i] = min(255, max(18, (norm * 255.0).roundToInt())).toByte()
            }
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
): Boolean {
    var drained = false
    while (true) {
        val outIdx = encoder.dequeueOutputBuffer(encInfo, 0L)
        if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            drained = true
            if (!isStarted()) {
                val track = muxer.addTrack(encoder.outputFormat)
                muxer.start()
                onStart(track)
            }
        } else if (outIdx >= 0) {
            drained = true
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
    return drained
}

private fun resampleToMonoPcm16(
    inputBytes: ByteArray,
    inputByteLen: Int,
    inRate: Int,
    inChannels: Int,
    outRate: Int,
    inShorts: ShortArray,
    outBytes: ByteArray,
    outFrames: Int
) {
    val inFrames = inputByteLen / (2 * inChannels)
    if (inFrames <= 0 || outFrames <= 0) return

    ByteBuffer.wrap(inputBytes, 0, inFrames * inChannels * 2)
        .order(ByteOrder.LITTLE_ENDIAN)
        .asShortBuffer()
        .get(inShorts, 0, inFrames * inChannels)

    if (inRate == outRate) {
        for (f in 0 until outFrames) {
            val sample = if (inChannels >= 2) {
                val base = f * inChannels
                ((inShorts[base].toInt() + inShorts[base + 1].toInt()) shr 1)
            } else {
                inShorts[f].toInt()
            }
            val bi = f * 2
            outBytes[bi] = (sample and 0xFF).toByte()
            outBytes[bi + 1] = ((sample shr 8) and 0xFF).toByte()
        }
        return
    }

    val stepFp = ((inFrames.toLong() shl 16) / outFrames)
    val maxSrcFp = ((inFrames - 1).toLong() shl 16)
    var srcFp = 0L

    for (f in 0 until outFrames) {
        val clampedFp = if (srcFp > maxSrcFp) maxSrcFp else srcFp
        val idx0 = (clampedFp ushr 16).toInt()
        val idx1 = if (idx0 + 1 < inFrames) idx0 + 1 else idx0
        val frac = (clampedFp and 0xFFFFL).toInt()

        val s0 = if (inChannels >= 2) {
            val b0 = idx0 * inChannels
            (inShorts[b0].toInt() + inShorts[b0 + 1].toInt()) shr 1
        } else {
            inShorts[idx0].toInt()
        }
        val s1 = if (inChannels >= 2) {
            val b1 = idx1 * inChannels
            (inShorts[b1].toInt() + inShorts[b1 + 1].toInt()) shr 1
        } else {
            inShorts[idx1].toInt()
        }

        val sample = (s0 + (((s1 - s0) * frac) shr 16)).coerceIn(-32768, 32767)
        val bi = f * 2
        outBytes[bi] = (sample and 0xFF).toByte()
        outBytes[bi + 1] = ((sample shr 8) and 0xFF).toByte()
        srcFp += stepFp
    }
}
