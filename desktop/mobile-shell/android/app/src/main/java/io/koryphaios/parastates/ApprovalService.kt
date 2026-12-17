package io.koryphaios.parastates

// Holds the ntfy subscription open with the screen off: Doze suspends a WebView's network access.

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.BufferedReader
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/** Approve and Reject are offered only for a message that asks for a verdict: any other action answers something else. */
internal fun offersVerdict(actions: JSONArray?): Boolean {
    if (actions == null) return false
    return (0 until actions.length()).any { i ->
        val body = actions.optJSONObject(i)?.optString("body").orEmpty()
        try {
            JSONObject(body).optString("k") == "allow"
        } catch (e: JSONException) {
            Log.w("ParastatesApproval", "unreadable action body", e)
            false
        }
    }
}

internal const val OPTION_BUTTONS_MAX = 2
private const val OPTION_LABEL_MAX = 64

internal class OptionButton(val index: Int, val label: String)

/**
 * One button per option of a choice question. Android shows three actions at most and "Answer…" is
 * always one of them, so a question with more than [OPTION_BUTTONS_MAX] options gets none. Every
 * action must be an option answer for THIS request at its own position: the index sent back is
 * the position, never a value read from the message.
 */
internal fun optionButtons(actions: JSONArray?, approvalId: String): List<OptionButton> {
    if (actions == null || actions.length() == 0 || actions.length() > OPTION_BUTTONS_MAX) return emptyList()
    return (0 until actions.length()).map { i ->
        val action = actions.optJSONObject(i) ?: return emptyList()
        if (!answersOption(action.opt("body") as? String, approvalId, i)) return emptyList()
        val label = cleanLabel(action.opt("label") as? String)
        if (label.isEmpty()) {
            Log.w("ParastatesApproval", "option action refused: empty label")
            return emptyList()
        }
        OptionButton(i, label)
    }
}

private fun isWhole(value: Any?, expected: Int) = (value is Int || value is Long) && (value as Number).toInt() == expected

private fun answersOption(body: String?, approvalId: String, index: Int): Boolean {
    if (body == null) return false
    return try {
        val answer = JSONObject(body)
        val matches = isWhole(answer.opt("v"), 1) &&
            answer.opt("t") == "answer" &&
            answer.opt("k") == "option" &&
            answer.opt("a") == approvalId &&
            isWhole(answer.opt("i"), index)
        if (!matches && answer.opt("k") == "option") {
            Log.w("ParastatesApproval", "option action refused: it does not answer this request at its position")
        }
        matches
    } catch (e: JSONException) {
        Log.w("ParastatesApproval", "unreadable option body", e)
        false
    }
}

/** A label is display text written by an agent: control, format and separator characters never reach the notification. */
private fun cleanLabel(raw: String?): String {
    if (raw == null) return ""
    val kept = StringBuilder()
    var i = 0
    while (i < raw.length) {
        val cp = raw.codePointAt(i)
        i += Character.charCount(cp)
        val type = Character.getType(cp)
        val dropped = Character.isISOControl(cp) ||
            type == Character.FORMAT.toInt() ||
            type == Character.LINE_SEPARATOR.toInt() ||
            type == Character.PARAGRAPH_SEPARATOR.toInt() ||
            type == Character.SURROGATE.toInt()
        if (!dropped) kept.appendCodePoint(cp)
    }
    val label = kept.toString().trim()
    return label.substring(0, label.offsetByCodePoints(0, minOf(OPTION_LABEL_MAX, label.codePointCount(0, label.length))))
}

/**
 * A PendingIntent is identified by action, data and component, never by extras, and FLAG_UPDATE_CURRENT
 * overwrites the extras of an identical one: the identity of a button must be injective in its triple,
 * which a hash is not (an agent chooses the approval id).
 */
internal fun answerIdentity(action: String, approvalId: String, optionIndex: Int): String {
    // One UTF-16 unit per 4 hex digits: lossless for any String, a lone surrogate included, which URLEncoder turns into "?".
    fun part(s: String) = s.map { it.code.toString(16).padStart(4, '0') }.joinToString("")
    return "parastates-answer://answer/${part(action)}/${part(approvalId)}/$optionIndex"
}

internal fun hasLoneSurrogate(s: String): Boolean {
    var i = 0
    while (i < s.length) {
        val c = s[i]
        if (Character.isHighSurrogate(c) && i + 1 < s.length && Character.isLowSurrogate(s[i + 1])) {
            i += 2
            continue
        }
        if (Character.isSurrogate(c)) return true
        i++
    }
    return false
}

/** `parastates://<view>/<id>` -> id, or null when it is not that view or the id is not well-formed text. */
internal fun deepLinkId(click: String, view: String): String? {
    val prefix = "parastates://$view/"
    if (!click.startsWith(prefix)) return null
    val raw = click.removePrefix(prefix)
    if (raw.isEmpty() || raw.length > 64) return null
    val id = try {
        java.net.URLDecoder.decode(raw, "UTF-8")
    } catch (_: Exception) {
        return null
    }
    if (hasLoneSurrogate(id)) {
        Log.w("ParastatesApproval", "deep link id holds an unpaired surrogate")
        return null
    }
    return id
}

class ApprovalService : android.app.Service() {

    companion object {
        const val CHANNEL_ID = "parastates-approvals"
        private const val TAG = "ParastatesApproval"

        /** Set by the plugin while its WebView is alive; tells the shell the service could not start. */
        @Volatile var onForegroundRefused: (() -> Unit)? = null

        const val EXTRA_SERVER = "server"
        const val EXTRA_TOPIC = "topic"
        const val EXTRA_TOKEN = "token"

        /** Actions the notification offers; handled by ApprovalActionReceiver. */
        const val ACTION_ALLOW = "io.koryphaios.parastates.ALLOW"
        const val ACTION_DENY = "io.koryphaios.parastates.DENY"
        const val ACTION_OPTION = "io.koryphaios.parastates.OPTION"
        const val EXTRA_OPTION_INDEX = "optionIndex"

        /** Action of the tap intent, handled by ApprovalTapActivity. */
        const val ACTION_OPEN = "io.koryphaios.parastates.OPEN"

        /** Every approval notification shares this id: the approval id is its tag, so two requests never share a slot. */
        const val APPROVAL_NOTIFICATION_ID = 2

        fun start(ctx: Context, server: String, topic: String, token: String) {
            val intent = Intent(ctx, ApprovalService::class.java)
                .putExtra(EXTRA_SERVER, server)
                .putExtra(EXTRA_TOPIC, topic)
                .putExtra(EXTRA_TOKEN, token)
            androidx.core.content.ContextCompat.startForegroundService(ctx, intent)
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, ApprovalService::class.java))
        }
    }

    @Volatile private var running = false
    private var worker: Thread? = null
    /** Last message id seen: a reconnect resumes instead of replaying. */
    @Volatile private var since: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val server = intent?.getStringExtra(EXTRA_SERVER) ?: return START_NOT_STICKY
        val topic = intent.getStringExtra(EXTRA_TOPIC) ?: return START_NOT_STICKY
        val token = intent.getStringExtra(EXTRA_TOKEN).orEmpty()

        ensureChannel()
        try {
            startForeground(1, ongoingNotification())
        } catch (e: SecurityException) {
            return refuseForeground(e)
        } catch (e: IllegalStateException) {
            // ForegroundServiceStartNotAllowedException (API 31+) lands here.
            return refuseForeground(e)
        }

        if (!running) {
            running = true
            worker = thread(name = "parastates-ntfy") { listen(server, topic, token) }
        }
        return START_REDELIVER_INTENT
    }

    // START_NOT_STICKY: a refusal repeats on every redelivery, so a sticky
    // return would restart the failing call in a loop.
    private fun refuseForeground(e: Exception): Int {
        Log.e(TAG, "startForeground refused: ${e.message}", e)
        onForegroundRefused?.invoke()
        stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        worker?.interrupt()
        worker = null
        super.onDestroy()
    }

    /** The held-open GET. Reconnects with a bounded backoff, forever. */
    private fun listen(server: String, topic: String, token: String) {
        var backoffMs = 2_000L
        while (running) {
            var conn: HttpURLConnection? = null
            try {
                val suffix = since?.let { "?since=$it" }.orEmpty()
                conn = (URL("$server/$topic/json$suffix").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    if (token.isNotEmpty()) setRequestProperty("Authorization", "Bearer $token")
                    // No read timeout: the stream is SUPPOSED to stay silent
                    // between messages; ntfy sends keepalives of its own.
                    readTimeout = 0
                    connectTimeout = 20_000
                }
                if (conn.responseCode !in 200..299) throw IllegalStateException("HTTP ${conn.responseCode}")
                backoffMs = 2_000L
                conn.inputStream.bufferedReader().use { reader -> drain(reader) }
            } catch (e: Exception) {
                // Never silent: a channel that stopped delivering without a
                // trace is the failure mode this whole feature cannot afford.
                android.util.Log.w("parastates", "ntfy subscription dropped", e)
            } finally {
                conn?.disconnect()
            }
            if (!running) return
            try {
                Thread.sleep(backoffMs)
            } catch (_: InterruptedException) {
                return
            }
            backoffMs = (backoffMs * 2).coerceAtMost(60_000L)
        }
    }

    private fun drain(reader: BufferedReader) {
        while (running) {
            val line = reader.readLine() ?: return
            if (line.isBlank()) continue
            val json = try {
                JSONObject(line)
            } catch (_: Exception) {
                continue
            }
            json.optString("id").takeIf { it.isNotEmpty() }?.let { since = it }
            val event = json.optString("event", "message")
            if (event != "message") continue
            onMessage(json)
        }
    }

    /**
     * Post or cancel a notification for one message.
     *
     * The `click` deep link is the only field trusted for routing — the title
     * and body are display strings written by an AGENT and are never parsed.
     */
    private fun onMessage(json: JSONObject) {
        val click = json.optString("click")
        val approvalId = deepLinkId(click, "approval")
        val settledId = deepLinkId(click, "settled")
        val manager = getSystemService(NotificationManager::class.java)

        if (settledId != null) {
            // ntfy cannot edit a delivered message, so a request answered
            // elsewhere is retired by cancelling its notification here.
            manager.cancel(settledId, APPROVAL_NOTIFICATION_ID)
            return
        }
        if (approvalId == null) return

        val title = json.optString("title").ifEmpty { "Parastates" }
        val body = json.optString("message")
        val hasButtons = offersVerdict(json.optJSONArray("actions"))

        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, ApprovalTapActivity::class.java)
                .setAction(ACTION_OPEN)
                .setData(Uri.parse(answerIdentity(ACTION_OPEN, approvalId, -1)))
                .putExtra("approvalId", approvalId)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setContentTitle(title)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(Notification.CATEGORY_CALL)
            .setAutoCancel(true)
            .setContentIntent(open)

        if (hasButtons) {
            builder.addAction(0, "Approve", answerIntent(ACTION_ALLOW, approvalId))
            builder.addAction(0, "Reject", answerIntent(ACTION_DENY, approvalId))
        }
        for (option in optionButtons(json.optJSONArray("actions"), approvalId)) {
            builder.addAction(0, option.label, answerIntent(ACTION_OPTION, approvalId, option.index))
        }
        // Free text can never be a notification action: an ntfy action carries
        // a FIXED body, and Android's RemoteInput would still have to reach our
        // compose logic. So this button opens the app on this request.
        builder.addAction(0, "Answer…", open)

        manager.notify(approvalId, APPROVAL_NOTIFICATION_ID, builder.build())
    }

    private fun answerIntent(action: String, approvalId: String, optionIndex: Int = -1): PendingIntent =
        PendingIntent.getBroadcast(
            this,
            0,
            Intent(this, ApprovalActionReceiver::class.java)
                .setAction(action)
                .setData(Uri.parse(answerIdentity(action, approvalId, optionIndex)))
                .putExtra("approvalId", approvalId)
                .putExtra(EXTRA_OPTION_INDEX, optionIndex),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

    private fun ongoingNotification(): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Parastates")
            .setContentText("Listening for approvals")
            // Minimum priority: the ongoing notification is the price Android
            // charges for the service, not something to draw attention to.
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .build()

    private fun ensureChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "A session is waiting for you"
            }
        )
    }
}
