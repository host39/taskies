package app.taskies

import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfDocument
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Opens generated attachments from the installed app's native blob store. */
@RunWith(AndroidJUnit4::class)
class AttachmentPreviewTest {
  private val app = ForegroundTask(TASK_ID)
  private val task = "document.querySelector('dialog.task-sheet[open]')"
  private val preview = previewFor(NAME)
  private val image = "($preview)?.querySelector('img[alt=\"$NAME\"]')"

  @Test
  fun previewsImagesAndPdfsAndOffersToSaveUnsupportedFiles() {
    app.open("Attachment preview fixture", seed = ::seedAttachments) {
      openImage()
      fitted("fits the image to the initial view")

      app.tap(control("Zoom In"), "zoom in")
      app.until("magnified image", """
        ($preview)?.querySelector('[aria-label="Fit Image"]')?.textContent === '125%' &&
          ($image)?.getBoundingClientRect().width > 96
      """)
      app.tap(control("Fit Image"), "fit image", minimumSize = 44)
      fitted("restored fit")

      app.back()
      closed()
      openImage()
      app.tap(control("Close Preview"), "close image preview", minimumSize = 44)
      closed()
      verifyPdfPreview()
      verifyUnsupportedFileDetails()
    }
  }

  private fun fitted(description: String) {
    app.until(description, """
      ($preview)?.querySelector('[aria-label="Fit Image"]')?.textContent === '100%' &&
        ($image)?.getBoundingClientRect().width === 96
    """)
  }

  private fun openImage() {
    val thumbnail = "($task)?.querySelector('button[aria-label=\"Preview $NAME\"] img')"
    app.until("PNG thumbnail decoded and Task Details settled", """
      ($thumbnail)?.naturalWidth === 96 &&
        ($thumbnail)?.naturalHeight === 64 &&
        ($task).getAnimations().every(animation => !animation.pending && animation.playState !== 'running')
    """)
    openAttachment(NAME)
    app.until("PNG preview dialog opened", "Boolean($preview)")
    app.until("decoded PNG inside its preview",
      "($image)?.complete === true && ($image)?.naturalWidth === 96 && ($image)?.naturalHeight === 64")
  }

  private fun control(name: String): String = "($preview)?.querySelector('[aria-label=\"$name\"]')"

  private fun closed() {
    app.until("only the preview closed", "($preview) === null && Boolean($task)")
  }

  private fun previewFor(name: String): String =
    "document.querySelector('dialog[open][aria-label=\"Preview $name\"]')"

  private fun openAttachment(name: String) {
    app.tap("($task)?.querySelector('button[aria-label=\"Preview $name\"]')", "preview $name")
  }

  private fun verifyPdfPreview() {
    openAttachment(PDF_NAME)
    val dialog = previewFor(PDF_NAME)
    val firstPage = "($dialog)?.querySelector('figure[aria-label=\"Page 1\"]')"
    val secondPage = "($dialog)?.querySelector('figure[aria-label=\"Page 2\"]')"
    val viewport = "($firstPage)?.parentElement"
    app.until("two PDF pages at the initial scroll position", """
      ($viewport)?.scrollTop === 0 &&
        ($dialog).querySelectorAll('figure').length === 2 &&
        Boolean($secondPage)
    """)
    app.until("first PDF page rendered red", renderedPage(firstPage, channel = 0))

    app.swipeUp(viewport, "scroll PDF pages")
    app.until("PDF scroll exposes the second page", """
      ($viewport)?.scrollTop > 0 &&
        ($secondPage)?.getBoundingClientRect().top < ($viewport)?.getBoundingClientRect().bottom
    """)
    app.until("second PDF page rendered blue", renderedPage(secondPage, channel = 2))

    val initialWidth = app.until("initial PDF page width", "($secondPage)?.clientWidth || null")
    app.tap("($dialog)?.querySelector('[aria-label=\"Zoom In\"]')", "zoom PDF in")
    app.until("PDF pages are magnified", "($secondPage)?.clientWidth > $initialWidth")
    app.tap("($dialog)?.querySelector('[aria-label=\"Zoom Out\"]')", "zoom PDF out")
    app.until("PDF pages are restored", "($secondPage)?.clientWidth === $initialWidth")

    app.tap("($dialog)?.querySelector('[aria-label=\"Close Preview\"]')",
      "close PDF preview", minimumSize = 44)
    app.until("only the PDF preview closed", "($dialog) === null && Boolean($task)")
  }

  private fun renderedPage(page: String, channel: Int): String = """
    (() => {
      const canvas = ($page)?.querySelector('canvas');
      if (!canvas?.width || !canvas.height) return false;
      const pixel = canvas.getContext('2d').getImageData(
        Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1
      ).data;
      return pixel[3] === 255 && pixel[$channel] > 200 &&
        pixel[($channel + 1) % 3] < 50 && pixel[($channel + 2) % 3] < 50;
    })()
  """

  private fun verifyUnsupportedFileDetails() {
    openAttachment(BINARY_NAME)
    val dialog = previewFor(BINARY_NAME)
    val details = "($dialog)?.querySelector('section[aria-label=\"Attachment Details\"]')"
    app.until("unsupported attachment offers Save File", """
      Boolean($details) &&
        Array.from(($details).querySelectorAll('dd'), field => field.textContent).join('|') ===
          '$BINARY_NAME|$BINARY_TYPE' &&
        Array.from(($details).querySelectorAll('button'), button => button.textContent.trim()).join('|') ===
          'Save File'
    """)
    app.tap("($dialog)?.querySelector('[aria-label=\"Close Preview\"]')",
      "close attachment details", minimumSize = 44)
    app.until("only attachment details closed", "($dialog) === null && Boolean($task)")
  }

  private fun seedAttachments(store: SQLiteDatabase) {
    val bitmap = Bitmap.createBitmap(96, 64, Bitmap.Config.ARGB_8888)
    val bytes = try {
      bitmap.eraseColor(Color.BLUE)
      ByteArrayOutputStream().use { output ->
        assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
        output.toByteArray()
      }
    } finally {
      bitmap.recycle()
    }
    seedAttachment(store, "attachment-preview-image", NAME, "image/png", bytes)
    seedAttachment(store, "attachment-preview-pdf", PDF_NAME, "application/pdf", pdfPages())
    seedAttachment(store, "attachment-preview-binary", BINARY_NAME, BINARY_TYPE,
      byteArrayOf(0, 1, 2, 3))
  }

  private fun pdfPages(): ByteArray {
    val document = PdfDocument()
    try {
      listOf(Color.RED, Color.BLUE).forEachIndexed { index, color ->
        val page = document.startPage(PdfDocument.PageInfo.Builder(240, 430, index + 1).create())
        page.canvas.drawColor(color)
        document.finishPage(page)
      }
      return ByteArrayOutputStream().use { output ->
        document.writeTo(output)
        output.toByteArray()
      }
    } finally {
      document.close()
    }
  }

  private fun seedAttachment(
    store: SQLiteDatabase, id: String, name: String, mimeType: String, bytes: ByteArray
  ) {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
      .joinToString("") { "%02x".format(it.toInt() and 0xff) }
    val row = JSONObject()
      .put("id", id).put("taskId", TASK_ID).put("name", name)
      .put("mimeType", mimeType).put("size", bytes.size).put("sha256", digest)
      .put("createdAt", 1000).put("updatedAt", 1000)
    store.execSQL("INSERT INTO records (kind, id, value) VALUES ('attachments', ?, ?)",
      arrayOf(id, row.toString()))
    store.execSQL("INSERT INTO blobs (id, bytes) VALUES (?, ?)", arrayOf(id, bytes))
  }

  private companion object {
    const val TASK_ID = "attachment-preview-task"
    const val NAME = "Fixture.png"
    const val PDF_NAME = "Fixture.pdf"
    const val BINARY_NAME = "Fixture.bin"
    const val BINARY_TYPE = "application/octet-stream"
  }
}
