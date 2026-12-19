package app.dudu.android

import app.dudu.android.data.BoardDisplayProperties
import org.junit.Assert.assertEquals
import org.junit.Test

class BoardDisplayTest {
    @Test fun missingChoicesStayHiddenAndSavedChoicesSurviveReloading() {
        val defaults = BoardDisplayProperties()
        assertEquals(defaults, BoardDisplayProperties.parse(null))
        assertEquals(defaults, BoardDisplayProperties.parse("invalid"))
        assertEquals(defaults, BoardDisplayProperties.parse("{}"))
        val projectOnly = BoardDisplayProperties(project = true)
        assertEquals(projectOnly, BoardDisplayProperties.parse("""{"project":true}"""))
        val both = projectOnly.copy(priority = true)
        assertEquals(both, BoardDisplayProperties.parse(both.saved()))
        assertEquals(defaults, BoardDisplayProperties.parse(defaults.saved()))
    }
}
