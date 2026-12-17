package io.koryphaios.parastates

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** A Deck as it was when it admitted this phone, and the credential it granted. */
class Admission(val deck: CompanionDeck, val credential: String)

private const val VERSION = 2

/**
 * Each admission, by deckId, bound to the armEpoch it was granted under, with
 * the endpoints to reach that Deck. A file under noBackupFilesDir rather than
 * SharedPreferences: the Capacitor Preferences plugin opens any
 * SharedPreferences file whose name the page passes to `configure({group})`, and
 * no installed plugin reaches this file.
 *
 * An entry without a version holds one `origin` and one `serverCertFingerprint`:
 * it reads as a single endpoint and takes the current form at the next write.
 */
class CompanionAdmissionStore internal constructor(
    private val file: File,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val warn: (String) -> Unit = { Log.w("parastates", it) }
) {

    companion object {
        /** The one bound on the Deck list: a Deck restart mints a new deckId, so old entries pile up. */
        private const val MAX_ENTRIES = 12

        // Each field at its longest; the two slashes of an origin cost one more
        // byte each because Android's JSONStringer escapes them.
        private val MAX_ENDPOINT_BYTES =
            """{"origin":"","serverCertFingerprint":""},""".length + MAX_ORIGIN_LENGTH + 2 + FINGERPRINT_LENGTH
        private val MAX_ENTRY_BYTES =
            """"":{"version":2,"armEpoch":"","endpoints":[],"credential":"","lastUsedEpochMs":},""".length +
                2 * ID_MAX_LENGTH + TOKEN_MAX_LENGTH + Long.MIN_VALUE.toString().length +
                CompanionDeck.MAX_ENDPOINTS * MAX_ENDPOINT_BYTES
        internal val MAX_FILE_BYTES = 2 + MAX_ENTRIES * MAX_ENTRY_BYTES
        private val LOCK = Any()

        fun of(context: Context): CompanionAdmissionStore =
            CompanionAdmissionStore(File(context.applicationContext.noBackupFilesDir, "companion-admissions.json"))
    }

    /**
     * Returns the deckId of the least recently used admission when one had to
     * make room. Throws, writing nothing, when the store on disk cannot be read.
     */
    fun save(deck: CompanionDeck, credential: String): String? {
        require(TOKEN_PATTERN.matches(credential))
        return synchronized(LOCK) {
            val all = stored() ?: throw IOException("companion admission store refused, nothing saved")
            all.put(deck.deckId, entryOf(deck, credential, nowMs()))
            var evicted: String? = null
            while (all.length() > MAX_ENTRIES) {
                // Never the one just granted, whatever the wall clock says.
                val oldest = all.keys().asSequence().filter { it != deck.deckId }
                    .minByOrNull { all.optJSONObject(it)?.optLong("lastUsedEpochMs") ?: 0L } ?: break
                all.remove(oldest)
                evicted = oldest
            }
            write(all)
            evicted
        }
    }

    fun markUsed(deckId: String) {
        synchronized(LOCK) {
            val all = read()
            val entry = all.optJSONObject(deckId) ?: return
            entry.put("lastUsedEpochMs", nowMs())
            write(all)
        }
    }

    /** The admission of this deckId under this armEpoch, or null. */
    fun get(deckId: String, armEpoch: String): Admission? = synchronized(LOCK) {
        val entry = read().optJSONObject(deckId) ?: return null
        admissionOf(deckId, entry)?.takeIf { it.deck.armEpoch == armEpoch }
    }

    /** Null for an entry of another version, or with anything invalid: no endpoint is dropped to save the rest. */
    private fun admissionOf(deckId: String, entry: JSONObject): Admission? {
        val armEpoch = entry.opt("armEpoch") as? String ?: return null
        val deck = when {
            entry.has("version") ->
                if (entry.opt("version") != VERSION || entry.epochMs("lastUsedEpochMs") == null ||
                    !entry.hasExactKeys("version", "armEpoch", "endpoints", "credential", "lastUsedEpochMs")
                ) null
                else CompanionDeck.of(deckId, armEpoch, entry.optJSONArray("endpoints"))
            entry.has("endpoints") -> null
            else -> CompanionDeck.of(
                deckId,
                armEpoch,
                listOf(CompanionEndpoint(entry.optString("origin"), entry.optString("serverCertFingerprint")))
            )
        } ?: return null
        val credential = entry.opt("credential") as? String
        return if (credential == null || !TOKEN_PATTERN.matches(credential)) null else Admission(deck, credential)
    }

    private fun entryOf(deck: CompanionDeck, credential: String, lastUsedEpochMs: Long): JSONObject =
        JSONObject()
            .put("version", VERSION)
            .put("armEpoch", deck.armEpoch)
            .put("endpoints", deck.endpointsJson())
            .put("credential", credential)
            .put("lastUsedEpochMs", lastUsedEpochMs)

    /** Throws when the admissions stay on disk: a caller must not report them erased. */
    fun clear() {
        synchronized(LOCK) {
            Files.deleteIfExists(file.toPath())
            Files.deleteIfExists(pending().toPath())
        }
    }

    fun forget(deckId: String) {
        synchronized(LOCK) {
            // An interrupted write can hold a Deck the file never got.
            Files.deleteIfExists(pending().toPath())
            // A store that cannot be read may still hold the credential: no success to report.
            val all = stored() ?: throw IOException("companion admission store refused, nothing forgotten")
            if (all.remove(deckId) != null) write(all)
        }
    }

    private fun read(): JSONObject = stored() ?: JSONObject()

    /** Empty when there is no file, null when the file is there and cannot be read. */
    private fun stored(): JSONObject? {
        if (!file.exists()) return JSONObject()
        if (file.length() > MAX_FILE_BYTES) {
            warn("companion admission store over $MAX_FILE_BYTES bytes, starting empty")
            return null
        }
        return try {
            JSONObject(file.readText(Charsets.UTF_8))
        } catch (e: Exception) {
            // Android's JSONException text quotes the whole input, credentials included.
            warn("companion admission store unreadable (${e.javaClass.simpleName}), starting empty")
            null
        }
    }

    /** Holds every credential of an interrupted write until something deletes it. */
    private fun pending() = File(file.parentFile, "${file.name}.tmp")

    /** Throws, leaving the file as it was, when the result could not be read back. */
    private fun write(all: JSONObject) {
        for (deckId in all.keys().asSequence().toList()) {
            val entry = all.optJSONObject(deckId) ?: continue
            if (entry.has("version")) continue
            val legacy = admissionOf(deckId, entry) ?: continue
            // A current entry needs a positive date; an undated one stays the oldest.
            all.put(deckId, entryOf(legacy.deck, legacy.credential, maxOf(1L, entry.optLong("lastUsedEpochMs"))))
        }
        val bytes = all.toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_FILE_BYTES) throw IOException("companion admission store would exceed $MAX_FILE_BYTES bytes")
        val tmp = pending()
        tmp.writeBytes(bytes)
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    }
}
