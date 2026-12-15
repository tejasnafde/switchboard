package app.switchboard.mobile.ui.thread

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LocalFileLinksTest {
    @Test
    fun `file links resolve to the path shown on tap`() {
        mapOf(
            "/Users/dev/acme/out/demo.pdf" to "/Users/dev/acme/out/demo.pdf",
            "/Users/dev/acme/web/index.html:3" to "/Users/dev/acme/web/index.html",
            "/Users/dev/acme/out/my%20report.csv" to "/Users/dev/acme/out/my report.csv",
            "file:///Users/dev/acme/out/demo.pdf" to "/Users/dev/acme/out/demo.pdf",
            "sandbox:/workspace/out/data.csv" to "/workspace/out/data.csv",
            "computer:///tmp/out.zip" to "/tmp/out.zip",
            "out/demo.pdf" to "out/demo.pdf",
            "C:\\work\\out.pdf" to "C:\\work\\out.pdf",
        ).forEach { (href, path) -> assertEquals(href, path, LocalFileLinks.path(href)) }
    }

    @Test
    fun `web links and scripts are not file links`() {
        listOf(
            "https://example.com/a.pdf", "mailto:dev@example.com", "tel:123", "#top", "",
            "javascript:/x/", "data:text/html,hi", "file://", "sandbox:",
        ).forEach { assertNull(it, LocalFileLinks.path(it)) }
    }
}
