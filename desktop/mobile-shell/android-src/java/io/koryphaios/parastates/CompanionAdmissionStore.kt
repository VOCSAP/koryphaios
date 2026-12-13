package io.koryphaios.parastates

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** A Deck as it was when it admitted this phone, and the credential it granted. */
class Admission(val deck: CompanionDeck, val credential: String)

/**
 * Each admission, by deckId, bound to the armEpoch it was granted under, with
 * the origin and pin to reach that Deck. A file under noBackupFilesDir rather
 * than SharedPreferences: the Capacitor Preferences plugin opens any
 * SharedPreferences file whose name the page passes to `configure({group})`, and
 * no installed plugin reaches this file.
 */
class CompanionAdmissionStore internal constructor(
    private val file: File,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val warn: (String) -> Unit = { Log.w("parastates", it) }
) {

    companion object {
        /** The one bound on the Deck list: a Deck restart mints a new deckId, so old entries pile up. */
        private const val MAX_ENTRIES = 12
        /** [MAX_ENTRIES] entries with every field at its longest stay well under this. */
        private const val MAX_FILE_BYTES = 16 * 1024
        private val LOCK = Any()

        fun of(context: Context): CompanionAdmissionStore =
            CompanionAdmissionStore(File(context.applicationContext.noBackupFilesDir, "companion-admissions.json"))
    }

    /** Returns the deckId of the least recently used admission when one had to make room. */
    fun save(deck: CompanionDeck, credential: String): String? {
        require(TOKEN_PATTERN.matches(credential))
        return synchronized(LOCK) {
            val all = read()
            all.put(
                deck.deckId,
                JSONObject()
                    .put("armEpoch", deck.armEpoch)
                    .put("origin", deck.origin)
                    .put("serverCertFingerprint", deck.serverCertFingerprint)
                    .put("credential", credential)
                    .put("lastUsedEpochMs", nowMs())
            )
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
        if (entry.opt("armEpoch") != armEpoch) return null
        val origin = entry.optString("origin")
        val deck = CompanionDeck.of(deckId, armEpoch, origin, entry.optString("serverCertFingerprint")) ?: return null
        val credential = entry.opt("credential") as? String
        if (credential == null || !TOKEN_PATTERN.matches(credential)) null else Admission(deck, credential)
    }

    fun clear() {
        synchronized(LOCK) {
            if (file.exists() && !file.delete()) warn("companion admission store could not be deleted")
        }
    }

    fun forget(deckId: String) {
        synchronized(LOCK) {
            val all = read()
            if (all.remove(deckId) != null) write(all)
        }
    }

    private fun read(): JSONObject {
        if (!file.exists()) return JSONObject()
        if (file.length() > MAX_FILE_BYTES) {
            warn("companion admission store over $MAX_FILE_BYTES bytes, starting empty")
            return JSONObject()
        }
        return try {
            JSONObject(file.readText(Charsets.UTF_8))
        } catch (e: Exception) {
            // Android's JSONException text quotes the whole input, credentials included.
            warn("companion admission store unreadable (${e.javaClass.simpleName}), starting empty")
            JSONObject()
        }
    }

    private fun write(all: JSONObject) {
        val tmp = File(file.parentFile, "${file.name}.tmp")
        tmp.writeText(all.toString(), Charsets.UTF_8)
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    }
}
