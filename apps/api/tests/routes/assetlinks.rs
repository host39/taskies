use axum::http::StatusCode;
use serde_json::json;

use crate::AndroidConfig;
use crate::helpers::testing::{app, app_with, config, get};

const PRINT: &str = "14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5";

#[tokio::test]
async fn is_missing_until_the_operator_names_the_certificates() {
    let response = get(app().await, "/.well-known/assetlinks.json").await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn lists_the_app_for_credential_manager() {
    let android = AndroidConfig {
        fingerprints: vec![PRINT.to_owned()],
        ..AndroidConfig::default()
    };
    let app = app_with(crate::AppConfig {
        android,
        ..config()
    })
    .await;
    let response = get(app, "/.well-known/assetlinks.json").await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(
        response.body,
        json!([{
            "relation": ["delegate_permission/common.get_login_creds"],
            "target": {
                "namespace": "android_app",
                "package_name": "app.taskies",
                "sha256_cert_fingerprints": [PRINT],
            },
        }])
    );
    assert!(
        response.headers["content-type"]
            .to_str()
            .expect("ascii")
            .starts_with("application/json")
    );
}
