//! The QR code of a new authenticator app's setup link (`otpauth://totp/...`, rsauth two-factor
//! authentication). Only the matrix crosses the boundary; the web app draws it as SVG, so the
//! secret in the link never leaves the device.

use qrcode::types::QrError;
use qrcode::{Color, EcLevel, QrCode};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

use crate::invalid;

/// The modules of `text`'s QR code, row by row: `1` dark, `0` light. The side is the square root
/// of the length; the quiet zone around it is the caller's. Throws `Invalid` for text too long
/// for a QR code.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = qrModules)]
pub fn qr_modules(text: &str) -> Result<Vec<u8>, JsValue> {
    modules(text).map_err(invalid)
}

/// Medium error correction: setup links are short, and phone cameras read them at a glance.
fn modules(text: &str) -> Result<Vec<u8>, QrError> {
    let code = QrCode::with_error_correction_level(text.as_bytes(), EcLevel::M)?;
    Ok(code
        .to_colors()
        .into_iter()
        .map(|color| u8::from(color == Color::Dark))
        .collect())
}

#[cfg(test)]
mod tests {
    use crate::qr::modules;

    const URI: &str = "otpauth://totp/Taskies:jane?secret=JBSWY3DPEHPK3PXP&issuer=Taskies";

    #[test]
    fn a_setup_link_becomes_a_square_matrix() {
        let cells = modules(URI).expect("encodes");
        let side = cells.len().isqrt();
        assert_eq!(side * side, cells.len());
        assert!(
            side >= 21 && (side - 17).is_multiple_of(4),
            "a QR version's side: {side}"
        );
        // The finder pattern's top left corner is dark, the module after its ring light.
        assert_eq!(cells[0], 1);
        assert_eq!(cells[side + 1], 0);
        assert!(cells.iter().all(|cell| *cell <= 1));
    }

    #[test]
    fn the_same_text_gives_the_same_code() {
        assert_eq!(
            modules(URI).expect("encodes"),
            modules(URI).expect("encodes")
        );
    }

    #[test]
    fn text_too_long_for_a_qr_code_fails() {
        assert!(modules(&"x".repeat(4000)).is_err());
    }
}
