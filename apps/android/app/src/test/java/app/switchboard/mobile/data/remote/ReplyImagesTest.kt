package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteRequestKey
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.platform.protocol.RequestSubmission
import app.switchboard.mobile.platform.protocol.RpcFailure
import app.switchboard.mobile.platform.protocol.TransportScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReplyImagesTest {
    private class FakeRemote(private val answers: MutableList<ReplyImageAnswer?>) : ReplyImageRemote {
        val versions = mutableListOf<String?>()

        override fun loadReplyImage(
            threadId: String,
            path: String,
            version: String?,
            callback: (RemoteResponse<ReplyImageAnswer>) -> Unit,
        ): RequestSubmission {
            versions += version
            val answer = answers.removeAt(0) ?: return RequestSubmission.Rejected(RpcFailure.ConnectionReplaced)
            callback(RemoteResponse(RemoteRequestKey("c", 1, "op"), RemoteOutcome.Success(answer)))
            return RequestSubmission.Accepted(1, TransportScope("d", "c", 1))
        }
    }

    @Test
    fun aKeptPictureIsReusedUntilTheFileChanges() = runBlocking {
        val remote = FakeRemote(
            mutableListOf(ReplyImageAnswer("1", "a", null), ReplyImageAnswer("1", null, null), ReplyImageAnswer("2", "b", null)),
        )
        val images = ReplyImages("t", remote)
        assertEquals(listOf("a", "a", "b"), List(3) { images.load("Shot", "/s.png").url })
        assertEquals(listOf(null, "1", "1"), remote.versions)
        assertEquals("b", images.peek("/s.png"))
    }

    @Test
    fun aMissingFileOrALostCallSaysSoAndForgetsThePicture() = runBlocking {
        val images = ReplyImages(
            "t",
            FakeRemote(mutableListOf(ReplyImageAnswer("1", "a", null), ReplyImageAnswer(null, null, "missing"), null)),
        )
        images.load("Shot", "/s.png")
        assertEquals("Shot is not on the computer any more", images.load("Shot", "/s.png").problem)
        assertNull(images.peek("/s.png"))
        assertEquals("Shot did not load", images.load("Shot", "/s.png").problem)
    }
}
