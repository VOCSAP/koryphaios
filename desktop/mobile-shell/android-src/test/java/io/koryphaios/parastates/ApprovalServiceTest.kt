package io.koryphaios.parastates

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ApprovalServiceTest {

    private fun actions(vararg bodies: String) =
        JSONArray().apply { bodies.forEach { put(JSONObject().put("action", "http").put("body", it)) } }

    private fun body(kind: String) = """{"v":1,"t":"answer","a":"appr-1","k":"$kind"}"""

    @Test fun aPermissionIsOfferedApproveAndReject() {
        assertTrue(offersVerdict(actions(body("allow"), body("deny"))))
    }

    @Test fun choicesAreNeverOfferedAsAVerdict() {
        assertFalse(offersVerdict(actions(body("option"), body("option"), body("option"))))
    }

    @Test fun aMessageWithoutAReadableActionOffersNone() {
        assertFalse(offersVerdict(null))
        assertFalse(offersVerdict(JSONArray()))
        assertFalse(offersVerdict(actions("not json")))
        assertFalse(offersVerdict(JSONArray().put(1)))
    }

    // The service cannot run on the JVM: that its notification asks this question is read as text.
    @Test fun theNotificationAsksWhetherAVerdictIsOffered() {
        val service = File("../../android-src/java/io/koryphaios/parastates/ApprovalService.kt").readText()
        assertTrue("val hasButtons = offersVerdict(json.optJSONArray(\"actions\"))" in service)
    }
}
