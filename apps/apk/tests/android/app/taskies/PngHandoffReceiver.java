package app.taskies;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Process;
import android.view.Gravity;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;

/** Runs in the test APK's own process and UID, using only Android framework and JDK classes. */
public final class PngHandoffReceiver extends Activity {
    static final String FILE_NAME = "Handoff Fixture.png";
    static final String MIME = "image/png";
    static final String RECEIPT_PREFIX = "Taskies PNG fixture result ";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        String result = readFixture();
        TextView receipt = new TextView(this);
        receipt.setGravity(Gravity.CENTER);
        receipt.setText(result.startsWith("received ") ? "PNG fixture received" : "PNG fixture rejected");
        receipt.setContentDescription(RECEIPT_PREFIX + result);
        setContentView(receipt);
    }

    private String readFixture() {
        Intent intent = getIntent();
        if (!Intent.ACTION_VIEW.equals(intent.getAction())) {
            return "wrong-action";
        }
        if (!MIME.equals(intent.getType())) {
            return "wrong-mime";
        }
        Uri uri = intent.getData();
        if (uri == null) {
            return "missing-uri";
        }
        if (!"content".equals(uri.getScheme())
                || !"app.taskies.attachments".equals(uri.getAuthority())
                || !FILE_NAME.equals(uri.getLastPathSegment())) {
            return "wrong-uri";
        }
        if (checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                != PackageManager.PERMISSION_GRANTED) {
            return "no-read-grant";
        }
        byte[] expected = fixturePng();
        byte[] received = new byte[expected.length];
        try {
            InputStream stream = getContentResolver().openInputStream(uri);
            if (stream == null) {
                return "unavailable-stream";
            }
            try (DataInputStream input = new DataInputStream(stream)) {
                input.readFully(received);
                if (input.read() != -1 || !Arrays.equals(expected, received)) {
                    return "different-bytes";
                }
            }
        } catch (EOFException error) {
            return "truncated-bytes";
        } catch (SecurityException error) {
            return "provider-denied";
        } catch (IOException error) {
            return "stream-error";
        } catch (IllegalArgumentException error) {
            return "provider-rejected-uri";
        }
        return "received " + digest(received) + " " + Process.myUid();
    }

    static byte[] fixturePng() {
        Bitmap bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888);
        try {
            bitmap.eraseColor(Color.GREEN);
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                throw new IllegalStateException("Could not encode PNG fixture");
            }
            return output.toByteArray();
        } finally {
            bitmap.recycle();
        }
    }

    static String digest(byte[] bytes) {
        byte[] digest;
        try {
            digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException("SHA-256 unavailable", error);
        }
        StringBuilder hex = new StringBuilder(2 * digest.length);
        for (byte value : digest) {
            hex.append(Character.forDigit((value & 0xf0) >>> 4, 16));
            hex.append(Character.forDigit(value & 0x0f, 16));
        }
        return hex.toString();
    }
}
