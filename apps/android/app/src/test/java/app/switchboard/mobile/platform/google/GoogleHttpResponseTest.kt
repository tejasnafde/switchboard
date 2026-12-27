package app.switchboard.mobile.platform.google

import app.switchboard.mobile.domain.google.GoogleCredentialBundle
import app.switchboard.mobile.domain.google.GoogleRefreshResult
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Test

/** The real transports over a canned Google answer: reading the body is where they once failed. */
class GoogleHttpResponseTest {
    private val credentials = GoogleCredentialBundle(clientId = "client", refreshToken = "refresh")

    private fun answering(body: String) = OkHttpClient.Builder().addInterceptor { chain ->
        Response.Builder()
            .request(chain.request())
            .protocol(Protocol.HTTP_1_1)
            .code(200)
            .message("OK")
            // No length, as in a chunked answer.
            .body(Buffer().writeUtf8(body).asResponseBody(null, -1L))
            .build()
    }.build()

    private fun refresh(body: String): GoogleRefreshResult {
        val result = CompletableFuture<GoogleRefreshResult>()
        OkHttpGoogleTokenExchange(answering(body)) { 1_000L }.refresh(credentials) { result.complete(it) }
        return result.get(5, TimeUnit.SECONDS)
    }

    @Test
    fun `a normal token answer refreshes the login`() {
        assertEquals(
            GoogleRefreshResult.Success(accessToken = "fresh", expiresAtEpochMs = 3_600_000L, email = null),
            refresh("""{"access_token":"fresh","expires_in":3599}"""),
        )
    }

    @Test
    fun `an answer over the size limit is refused`() {
        val padding = " ".repeat(256 * 1024)
        assertEquals(
            GoogleRefreshResult.Failure("invalid_response"),
            refresh("""{"access_token":"fresh","expires_in":3599}$padding"""),
        )
    }

    @Test
    fun `an empty revoke answer counts as revoked`() {
        for (body in listOf("", "{}")) {
            val result = CompletableFuture<GoogleRemoteRevokeResult>()
            OkHttpGoogleRevokeTransport(answering(body))
                .revoke(GoogleRevokeHttpContract.request(credentials)!!) { result.complete(it) }
            assertEquals(GoogleRemoteRevokeResult.Revoked, result.get(5, TimeUnit.SECONDS))
        }
    }
}
