package io.koryphaios.parastates

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * The credential of each admission, by deckId, bound to the armEpoch it was
 * granted under. A file under noBackupFilesDir rather than SharedPreferences:
 * the Capacitor Preferences plugin opens any SharedPreferences file whose name
 * the page passes to `configure({group})`, and no installed plugin reaches this file.
 */
class CompanionAdmissionStore internal constructor(
    private val file: File,
    private val warn: (String) -> Unit = { Log.w("parastates", it) }
) {

    companion object {
        /** Same bound as the shell's Deck list; a Deck restart mints a new deckId, so old entries pile up. */
        private const val MAX_ENTRIES = 12
        /** [MAX_ENTRIES] entries with every field at its longest stay well under this. */
        private const val MAX_FILE_BYTES = 16 * 1024
        private val LOCK = Any()

        fun of(context: Context): CompanionAdmissionStore =
            CompanionAdmissionStore(File(context.applicationContext.noBackupFilesDir, "companion-admissions.json"))
    }

    fun save(deckId: String, armEpoch: String, credential: String) {
        require(ID_PATTERN.matches(deckId) && ID_PATTERN.matches(armEpoch) && TOKEN_PATTERN.matches(credential))
        synchronized(LOCK) {
            val all = read()
            all.put(
                deckId,
                JSONObject()
                    .put("armEpoch", armEpoch)
                    .put("credential", credential)
                    .put("savedAtEpochMs", System.currentTimeMillis())
            )
            while (all.length() > MAX_ENTRIES) {
                val oldest = all.keys().asSequence().minByOrNull { all.optJSONObject(it)?.optLong("savedAtEpochMs") ?: 0L } ?: break
                all.remove(oldest)
            }
            write(all)
        }
    }

    /** The credential granted to this deckId under this armEpoch, or null. */
    fun get(deckId: String, armEpoch: String): String? = synchronized(LOCK) {
        val entry = read().optJSONObject(deckId) ?: return null
        val credential = entry.opt("credential") as? String
        if (entry.opt("armEpoch") != armEpoch || credential == null || !TOKEN_PATTERN.matches(credential)) null else credential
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
