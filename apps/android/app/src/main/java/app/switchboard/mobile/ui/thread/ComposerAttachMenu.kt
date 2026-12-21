package app.switchboard.mobile.ui.thread

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.switchboard.mobile.ui.theme.SwitchboardDimensions
import java.io.File

internal const val CAMERA_DENIED_NOTICE =
    "Camera access is off. To take a photo for a message, allow Switchboard to use the camera in Settings > Apps > Switchboard > Permissions."

/**
 * The composer's attach button: Photos (the system photo picker), Camera, or
 * Files. Every choice hands content uris to [onUris], the same image path.
 */
@Composable
internal fun ComposerAttachMenu(
    enabled: Boolean,
    onUris: (List<Uri>) -> Unit,
    /** A line to show under the composer, or null to clear it. */
    onNotice: (String?) -> Unit,
) {
    val context = LocalContext.current
    var open by remember { mutableStateOf(false) }
    // Survives the camera activity recreating this one.
    var pendingPhoto by rememberSaveable { mutableStateOf<String?>(null) }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
        if (uris.isNotEmpty()) onUris(uris)
    }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) onUris(uris)
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        val uri = pendingPhoto
        pendingPhoto = null
        if (saved && uri != null) onUris(listOf(Uri.parse(uri)))
    }
    fun launchCamera() {
        val uri = context.newCameraPhotoUri()
        pendingPhoto = uri.toString()
        try {
            camera.launch(uri)
        } catch (err: ActivityNotFoundException) {
            pendingPhoto = null
            onNotice("No camera app is available on this phone.")
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCamera() else onNotice(CAMERA_DENIED_NOTICE)
    }
    Box {
        IconButton(
            onClick = { open = true },
            enabled = enabled,
            modifier = Modifier.size(SwitchboardDimensions.minimumTouchTarget),
        ) {
            Icon(Icons.Filled.Add, contentDescription = "Attach file")
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(text = { Text("Photos") }, onClick = {
                open = false
                onNotice(null)
                photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
            })
            DropdownMenuItem(text = { Text("Camera") }, onClick = {
                open = false
                onNotice(null)
                // The manifest declares CAMERA for pairing, so the capture intent needs the grant too.
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    launchCamera()
                } else {
                    permission.launch(Manifest.permission.CAMERA)
                }
            })
            DropdownMenuItem(text = { Text("Files") }, onClick = {
                open = false
                onNotice(null)
                files.launch(arrayOf("*/*"))
            })
        }
    }
}

/**
 * A fresh file under cache/camera/ for the camera app to write. Earlier shots
 * are deleted first: the draft copied each one into its own storage when it
 * was attached.
 */
private fun Context.newCameraPhotoUri(): Uri {
    val dir = File(cacheDir, "camera").apply { mkdirs() }
    dir.listFiles()?.forEach { it.delete() }
    val file = File(dir, "photo-${System.currentTimeMillis()}.jpg")
    return FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
}
