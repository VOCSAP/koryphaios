package io.koryphaios.parastates

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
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

    private fun option(approvalId: String, index: Int, label: String = "Choice $index") =
        JSONObject()
            .put("action", "http")
            .put("label", label)
            .put("body", """{"v":1,"t":"answer","a":"$approvalId","k":"option","i":$index}""")

    private fun options(approvalId: String, vararg items: JSONObject) =
        JSONArray().apply { items.forEach { put(it) } }

    private fun readOptions(actions: JSONArray?, approvalId: String = "appr-1") =
        optionButtons(actions, approvalId).map { it.index to it.label }

    @Test fun oneOrTwoOptionsBecomeButtonsByPosition() {
        assertEquals(listOf(0 to "Pear"), readOptions(options("appr-1", option("appr-1", 0, "Pear"))))
        assertEquals(
            listOf(0 to "Pear", 1 to "Plum"),
            readOptions(options("appr-1", option("appr-1", 0, "Pear"), option("appr-1", 1, "Plum")))
        )
    }

    @Test fun moreOptionsThanTheNotificationHasRoomForGetNoButton() {
        val three = options("appr-1", option("appr-1", 0), option("appr-1", 1), option("appr-1", 2))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(three))
    }

    @Test fun anActionAnsweringAnotherRequestOffersNothing() {
        val mixed = options("appr-1", option("appr-1", 0), option("appr-2", 1))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(mixed))
    }

    @Test fun anActionNotAtItsOwnPositionOffersNothing() {
        val shifted = options("appr-1", option("appr-1", 1), option("appr-1", 0))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(shifted))
    }

    @Test fun anythingButOptionAnswersOffersNothing() {
        val verdict = options("appr-1", option("appr-1", 0), actions(body("deny")).getJSONObject(0))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(verdict))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(actions("not json")))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(null))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(JSONArray()))
    }

    @Test fun anAnswerThatIsNotAV1OptionOffersNothingEvenAtTheRightPosition() {
        fun only(body: String) =
            options("appr-1", JSONObject().put("action", "http").put("label", "Pear").put("body", body))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(only("""{"v":1,"t":"answer","a":"appr-1","k":"deny","i":0}""")))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(only("""{"v":2,"t":"answer","a":"appr-1","k":"option","i":0}""")))
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(only("""{"v":1,"t":"pair","a":"appr-1","k":"option","i":0}""")))
    }

    @Test fun anOptionWithoutAWholeIndexOffersNothing() {
        val stringIndex = JSONObject()
            .put("action", "http").put("label", "Pear")
            .put("body", """{"v":1,"t":"answer","a":"appr-1","k":"option","i":"0"}""")
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(options("appr-1", stringIndex)))
    }

    private fun cp(code: Int) = String(Character.toChars(code))

    @Test fun aLabelIsDisplayTextCleanedAndCapped() {
        val hostile = "  Pe\u0000ar${cp(0x202E)}\n  "
        assertEquals(listOf(0 to "Pear"), readOptions(options("appr-1", option("appr-1", 0, hostile))))
        assertEquals(64, optionButtons(options("appr-1", option("appr-1", 0, "x".repeat(200))), "appr-1")[0].label.length)
        assertEquals(emptyList<Pair<Int, String>>(), readOptions(options("appr-1", option("appr-1", 0, " ${cp(0x202E)}\u0007 "))))
    }

    @Test fun formatCharactersOutsideTheBasicPlaneAreDroppedToo() {
        val tagged = "Pe${cp(0xE0020)}a${cp(0xE0001)}r"
        assertEquals(listOf(0 to "Pear"), readOptions(options("appr-1", option("appr-1", 0, tagged))))
    }

    @Test fun aLoneSurrogateInALabelIsDropped() {
        val lone = String(charArrayOf(0xD800.toChar()))
        assertEquals(listOf(0 to "Pear"), readOptions(options("appr-1", option("appr-1", 0, "Pe${lone}ar"))))
    }

    @Test fun aLabelIsCappedByCodePointNeverInsideAPair() {
        val emoji = cp(0x1F600)
        val whole = "x".repeat(63) + emoji
        assertEquals(whole, optionButtons(options("appr-1", option("appr-1", 0, whole)), "appr-1")[0].label)
        val capped = optionButtons(options("appr-1", option("appr-1", 0, emoji.repeat(65))), "appr-1")[0].label
        assertEquals(64, capped.codePointCount(0, capped.length))
        assertFalse(hasLoneSurrogate(capped))
    }

    @Test fun anOptionAnswerCarriesItsIndexAndNothingTakenFromTheMessage() {
        val answer = JSONObject(answerBody("appr-1", "option", "Pixel", 1))
        assertEquals(1, answer.getInt("v"))
        assertEquals("answer", answer.getString("t"))
        assertEquals("appr-1", answer.getString("a"))
        assertEquals("option", answer.getString("k"))
        assertEquals(1, answer.getInt("i"))
        assertEquals("Pixel", answer.getString("d"))
        assertEquals(setOf("v", "t", "a", "k", "d", "i"), answer.keys().asSequence().toSet())
    }

    @Test fun aVerdictAnswerCarriesNoIndex() {
        assertFalse(JSONObject(answerBody("appr-1", "allow", "", null)).has("i"))
    }

    @Test fun everyButtonOfEveryRequestHasItsOwnPendingIntentIdentity() {
        val identities = listOf(
            answerIdentity(ApprovalService.ACTION_OPTION, "appr-1", 0),
            answerIdentity(ApprovalService.ACTION_OPTION, "appr-1", 1),
            answerIdentity(ApprovalService.ACTION_ALLOW, "appr-1", -1),
            answerIdentity(ApprovalService.ACTION_DENY, "appr-1", -1),
            answerIdentity(ApprovalService.ACTION_OPTION, "a", 1),
            answerIdentity(ApprovalService.ACTION_OPTION, "a/1", 1),
            answerIdentity(ApprovalService.ACTION_OPTION, "a%2F1", 1),
            answerIdentity(ApprovalService.ACTION_OPTION, "a#1", 1),
        )
        assertEquals(identities.size, identities.toSet().size)
    }

    @Test fun anApprovalIdCannotAddASegmentAQueryOrAFragmentToTheIdentity() {
        val rest = answerIdentity(ApprovalService.ACTION_OPTION, "a?b#c/d", 0).removePrefix("parastates-answer://answer/")
        assertEquals(3, rest.split("/").size)
        assertFalse('?' in rest || '#' in rest)
    }

    // An agent chooses the approval id, so it can pick one whose 32-bit hash equals a pending question's.
    @Test fun twoRequestsWhoseHashesCollideNeverShareAPendingIntent() {
        assertEquals("appr-Aa".hashCode(), "appr-BB".hashCode())
        assertNotEquals(
            answerIdentity(ApprovalService.ACTION_OPTION, "appr-Aa", 0),
            answerIdentity(ApprovalService.ACTION_OPTION, "appr-BB", 0)
        )
    }

    @Test fun aLoneSurrogateNeverAliasesAnotherApprovalIdInTheIdentity() {
        val lone = String(charArrayOf(0xD800.toChar()))
        assertNotEquals(
            answerIdentity(ApprovalService.ACTION_OPTION, "?", 0),
            answerIdentity(ApprovalService.ACTION_OPTION, lone, 0)
        )
        assertNotEquals(
            answerIdentity(ApprovalService.ACTION_OPTION, lone, 0),
            answerIdentity(ApprovalService.ACTION_OPTION, String(charArrayOf(0xDC00.toChar())), 0)
        )
    }

    @Test fun idsMadeOfShortAndLongUnitsNeverRunTogetherIntoOneIdentity() {
        assertNotEquals(
            answerIdentity(ApprovalService.ACTION_OPTION, "\u0001\u0001", 0),
            answerIdentity(ApprovalService.ACTION_OPTION, "\u0011", 0)
        )
    }

    @Test fun onlyAnUnpairedSurrogateCountsAsMalformed() {
        val high = 0xD83D.toChar()
        val low = 0xDE00.toChar()
        assertFalse(hasLoneSurrogate("appr-1"))
        assertFalse(hasLoneSurrogate("a${high}${low}b"))
        assertTrue(hasLoneSurrogate("a${high}"))
        assertTrue(hasLoneSurrogate("${low}a"))
        assertTrue(hasLoneSurrogate("${high}b${low}"))
        assertTrue(hasLoneSurrogate("${high}${high}${low}x${low}"))
    }

    @Test fun aDeepLinkIdWithAnUnpairedSurrogateIsRefused() {
        val lone = String(charArrayOf(0xD800.toChar()))
        assertNull(deepLinkId("parastates://approval/a$lone", "approval"))
        assertNull(deepLinkId("parastates://settled/$lone", "settled"))
    }

    @Test fun aWellFormedDeepLinkIdIsStillRead() {
        assertEquals("appr-1", deepLinkId("parastates://approval/appr-1", "approval"))
        assertEquals("a?b", deepLinkId("parastates://approval/a%3Fb", "approval"))
        val pair = String(charArrayOf(0xD83D.toChar(), 0xDE00.toChar()))
        assertEquals("x$pair", deepLinkId("parastates://settled/x$pair", "settled"))
        assertNull(deepLinkId("parastates://settled/appr-1", "approval"))
        assertNull(deepLinkId("parastates://approval/", "approval"))
    }

    // Neither class can run on the JVM: that they are wired to the functions above is read as text.
    @Test fun theNotificationOffersTheOptionButtonsItIsGiven() {
        val service = File("../../android-src/java/io/koryphaios/parastates/ApprovalService.kt").readText()
        assertTrue("for (option in optionButtons(json.optJSONArray(\"actions\"), approvalId)) {" in service)
        assertTrue("builder.addAction(0, option.label, answerIntent(ACTION_OPTION, approvalId, option.index))" in service)
        assertTrue(".setData(Uri.parse(answerIdentity(action, approvalId, optionIndex)))" in service)
        assertTrue(".putExtra(EXTRA_OPTION_INDEX, optionIndex)" in service)
        assertTrue("val approvalId = deepLinkId(click, \"approval\")" in service)
        assertTrue("val settledId = deepLinkId(click, \"settled\")" in service)
    }

    @Test fun theReceiverAnswersAnOptionByItsIndexOnly() {
        val receiver = File("../../android-src/java/io/koryphaios/parastates/ApprovalActionReceiver.kt").readText()
        assertTrue("ApprovalService.ACTION_OPTION -> if (index >= 0) \"option\" else {" in receiver)
        assertTrue("android.util.Log.w(\"parastates\", \"option answer without an index\")" in receiver)
        assertTrue("answerBody(approvalId, kind, device, index)" in receiver)
    }

    @Test fun twoApprovalIdsWithOneHashCodeGetTwoTapIdentitiesApartFromEveryButton() {
        assertEquals("appr-Aa".hashCode(), "appr-BB".hashCode())
        val open = ApprovalService.ACTION_OPEN
        val tapA = answerIdentity(open, "appr-Aa", -1)
        assertNotEquals(tapA, answerIdentity(open, "appr-BB", -1))
        val buttons = listOf(ApprovalService.ACTION_ALLOW, ApprovalService.ACTION_DENY, ApprovalService.ACTION_OPTION)
        for (action in buttons) assertNotEquals(tapA, answerIdentity(action, "appr-Aa", -1))
    }

    // NotificationManager and PendingIntent cannot run on the JVM: the keying of the notification and of the tap is read as text.
    @Test fun theNotificationAndItsTapAreKeyedByTheApprovalIdNotByAHash() {
        val service = File("../../android-src/java/io/koryphaios/parastates/ApprovalService.kt").readText()
        assertTrue(".setData(Uri.parse(answerIdentity(ACTION_OPEN, approvalId, -1)))" in service)
        assertTrue("manager.notify(approvalId, APPROVAL_NOTIFICATION_ID, builder.build())" in service)
        assertTrue("manager.cancel(settledId, APPROVAL_NOTIFICATION_ID)" in service)
        val receiver = File("../../android-src/java/io/koryphaios/parastates/ApprovalActionReceiver.kt").readText()
        assertTrue(".cancel(approvalId, ApprovalService.APPROVAL_NOTIFICATION_ID)" in receiver)
        assertFalse("approvalId.hashCode()" in service)
        assertFalse("approvalId.hashCode()" in receiver)
    }
}
