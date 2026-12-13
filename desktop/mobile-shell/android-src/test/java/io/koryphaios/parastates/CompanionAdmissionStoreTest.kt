package io.koryphaios.parastates

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

private val CREDENTIAL = "k".repeat(32)

class CompanionAdmissionStoreTest {

    @get:Rule val tmp = TemporaryFolder()

    private val logged = mutableListOf<String>()

    private fun file() = File(tmp.root, "admissions.json")

    private fun store() = CompanionAdmissionStore(file()) { logged.add(it) }

    @Test fun aCredentialFromAnOlderArmEpochIsNotReturned() {
        val store = store()
        store.save("deck1", "epoch1", CREDENTIAL)
        assertEquals(CREDENTIAL, store.get("deck1", "epoch1"))
        assertNull(store.get("deck1", "epoch2"))
    }

    @Test fun anUnreadableFileIsReportedWithoutAnyOfItsContent() {
        // This JSON library quotes a duplicated key in its exception, as Android's quotes the whole input.
        val sentinel = "sentinel-7f3a9c"
        file().writeText("""{"$sentinel":1,"$sentinel":2}""")
        assertNull(store().get("deck1", "epoch1"))
        assertEquals(1, logged.size)
        assertFalse(logged.single(), logged.single().contains(sentinel))
    }

    @Test fun aFileOverTheSizeBoundIsRefusedWithoutLoggingIt() {
        val entry = """"deck1":{"armEpoch":"epoch1","credential":"$CREDENTIAL"}"""
        file().writeText("""{$entry,"pad":"${"x".repeat(16 * 1024)}"}""")
        assertNull(store().get("deck1", "epoch1"))
        assertEquals(1, logged.size)
        assertFalse(logged.single(), logged.single().contains(CREDENTIAL))
    }

    @Test fun aFullStoreOfLongestEntriesStaysReadable() {
        val store = store()
        val deckIds = (1..12).map { "d$it".padEnd(64, 'a') }
        val armEpoch = "e".repeat(64)
        val credential = "k".repeat(128)
        deckIds.forEach { store.save(it, armEpoch, credential) }
        deckIds.forEach { assertEquals(credential, store.get(it, armEpoch)) }
        assertTrue(logged.toString(), logged.isEmpty())
    }
}
