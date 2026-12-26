//! S3 requests without IO: object names, SigV4 presigned URLs (`rusty-s3`), and the parsing of
//! listings and error bodies. Signed URLs carry a signature and the access key id, so they are
//! never logged or put into an error.

use std::time::Duration;

use jiff::Timestamp;
use rusty_s3::actions::ListObjectsV2;
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use taskies_core::{BlobKey, Stored};
use url::Url;
use uuid::Uuid;

use crate::s3::config::S3Config;

/// How long a signed URL is valid; each one is sent right away.
const EXPIRES: Duration = Duration::from_secs(5 * 60);
/// Keys per listing page (S3's largest).
const PAGE: usize = 1000;

/// Signs the requests of one bucket.
pub(super) struct Requests {
    bucket: Bucket,
    credentials: Credentials,
}

/// One page of a listing and the token of the next, if any.
#[derive(Debug, Eq, PartialEq)]
pub(super) struct Page<T> {
    pub items: Vec<T>,
    pub next: Option<String>,
}

/// The object name of a file: `<user id>/<key name>`.
pub(super) fn object(key: &BlobKey) -> String {
    format!("{}/{}", key.user.hyphenated(), key.name())
}

fn prefix(user: Uuid) -> String {
    format!("{}/", user.hyphenated())
}

impl Requests {
    /// Fails with the name of the variable that is wrong.
    pub(super) fn new(config: &S3Config) -> Result<Self, &'static str> {
        let endpoint = Url::parse(&config.endpoint).map_err(|_| "S3_ENDPOINT")?;
        if !matches!(endpoint.scheme(), "http" | "https") || endpoint.host_str().is_none() {
            return Err("S3_ENDPOINT");
        }
        let style = if config.path_style {
            UrlStyle::Path
        } else {
            UrlStyle::VirtualHost
        };
        let bucket = Bucket::new(
            endpoint,
            style,
            config.bucket.clone(),
            config.region.clone(),
        )
        .map_err(|_| "S3_BUCKET")?;
        Ok(Self {
            bucket,
            credentials: Credentials::new(
                config.access_key_id.clone(),
                config.secret_access_key.clone(),
            ),
        })
    }

    /// `PUT` the file.
    pub(super) fn put(&self, key: &BlobKey, time: &Timestamp) -> Url {
        let name = object(key);
        self.bucket
            .put_object(Some(&self.credentials), &name)
            .sign_with_time(EXPIRES, time)
    }

    /// `GET` the file.
    pub(super) fn get(&self, key: &BlobKey, time: &Timestamp) -> Url {
        let name = object(key);
        self.bucket
            .get_object(Some(&self.credentials), &name)
            .sign_with_time(EXPIRES, time)
    }

    /// `HEAD` the file (S3 answers a delete with `204` whether or not it existed).
    pub(super) fn head(&self, key: &BlobKey, time: &Timestamp) -> Url {
        let name = object(key);
        self.bucket
            .head_object(Some(&self.credentials), &name)
            .sign_with_time(EXPIRES, time)
    }

    /// `DELETE` the file.
    pub(super) fn delete(&self, key: &BlobKey, time: &Timestamp) -> Url {
        let name = object(key);
        self.bucket
            .delete_object(Some(&self.credentials), &name)
            .sign_with_time(EXPIRES, time)
    }

    /// `GET` one page of the user's files.
    pub(super) fn list(&self, user: Uuid, token: Option<&str>, time: &Timestamp) -> Url {
        let mut action = self.listing(token);
        action.with_prefix(prefix(user));
        action.sign_with_time(EXPIRES, time)
    }

    /// `GET` one page of the user folders (`<user id>/` prefixes).
    pub(super) fn users(&self, token: Option<&str>, time: &Timestamp) -> Url {
        let mut action = self.listing(token);
        action.with_delimiter("/");
        action.sign_with_time(EXPIRES, time)
    }

    /// `PUT` the bucket itself (tests against a scratch MinIO only).
    #[cfg(test)]
    pub(super) fn create_bucket(&self, time: &Timestamp) -> Url {
        self.bucket
            .create_bucket(&self.credentials)
            .sign_with_time(EXPIRES, time)
    }

    fn listing<'a>(&'a self, token: Option<&'a str>) -> ListObjectsV2<'a> {
        let mut action = self.bucket.list_objects_v2(Some(&self.credentials));
        action.with_max_keys(PAGE);
        if let Some(token) = token {
            action.with_continuation_token(token);
        }
        action
    }
}

/// The files of a [`Requests::list`] page. Objects whose name [`BlobKey::parse`] refuses (an
/// operator's files, unfinished uploads of other tools) are left out.
pub(super) fn files(user: Uuid, xml: &str) -> Result<Page<Stored>, String> {
    let listing = ListObjectsV2::parse_response(xml).map_err(|error| error.to_string())?;
    let prefix = prefix(user);
    let items = listing
        .contents
        .into_iter()
        .filter_map(|content| {
            let key = BlobKey::parse(user, content.key.strip_prefix(&prefix)?)?;
            let modified = content
                .last_modified
                .as_deref()
                .and_then(|value| value.parse::<Timestamp>().ok())
                .map_or(0, Timestamp::as_millisecond);
            Some(Stored {
                key,
                size: content.size.unwrap_or(0),
                modified,
            })
        })
        .collect();
    Ok(Page {
        items,
        next: listing.next_continuation_token,
    })
}

/// The users of a [`Requests::users`] page: prefixes that are exactly a hyphenated UUID and
/// `/`.
pub(super) fn users(xml: &str) -> Result<Page<Uuid>, String> {
    let listing = ListObjectsV2::parse_response(xml).map_err(|error| error.to_string())?;
    let items = listing
        .common_prefixes
        .iter()
        .filter_map(|common| {
            let name = common.prefix.strip_suffix('/')?;
            let user = Uuid::parse_str(name).ok()?;
            (user.hyphenated().to_string() == name).then_some(user)
        })
        .collect();
    Ok(Page {
        items,
        next: listing.next_continuation_token,
    })
}

/// The `<Code>` of an S3 error body (`NoSuchBucket`, `SignatureDoesNotMatch`), which names the
/// problem without echoing the request.
pub(super) fn error_code(xml: &str) -> Option<&str> {
    let (_, after_opening) = xml.split_once("<Code>")?;
    let (code, _) = after_opening.split_once("</Code>")?;
    (!code.is_empty() && code.len() <= 64 && code.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        .then_some(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The credentials of AWS's SigV4 examples.
    fn config(endpoint: &str, path_style: bool) -> S3Config {
        S3Config {
            endpoint: endpoint.to_owned(),
            region: "us-east-1".to_owned(),
            bucket: "examplebucket".to_owned(),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_owned(),
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".to_owned(),
            path_style,
        }
    }

    /// Fri, 24 May 2013 00:00:00 GMT, the date of AWS's examples.
    fn time() -> Timestamp {
        Timestamp::from_second(1_369_353_600).expect("time")
    }

    fn key() -> BlobKey {
        BlobKey::new(Uuid::nil(), "a1")
    }

    #[test]
    fn names_objects_by_user_and_key() {
        let key = key();
        assert_eq!(
            object(&key),
            format!("00000000-0000-0000-0000-000000000000/{}", key.name())
        );
    }

    #[test]
    fn builds_virtual_host_and_path_style_urls() {
        let at = time();
        let virtual_host = Requests::new(&config("https://s3.amazonaws.com", false)).expect("ok");
        let url = virtual_host.get(&key(), &at);
        assert_eq!(url.host_str(), Some("examplebucket.s3.amazonaws.com"));
        assert_eq!(url.path(), format!("/{}", object(&key())));

        let path = Requests::new(&config("http://localhost:9000", true)).expect("ok");
        let url = path.put(&key(), &at);
        assert_eq!(url.scheme(), "http");
        assert_eq!(url.host_str(), Some("localhost"));
        assert_eq!(url.port(), Some(9000));
        assert_eq!(url.path(), format!("/examplebucket/{}", object(&key())));
    }

    #[test]
    fn signs_like_the_aws_example() {
        // AWS's presigned GET example (the SigV4 query string authentication documentation),
        // for the object `test.txt`.
        let requests = Requests::new(&config("https://s3.amazonaws.com", false)).expect("ok");
        let url = requests
            .bucket
            .get_object(Some(&requests.credentials), "test.txt")
            .sign_with_time(Duration::from_secs(86400), &time());
        assert_eq!(
            url.as_str(),
            "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256\
             &X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request\
             &X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host\
             &X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
        );
    }

    #[test]
    fn signs_every_request_for_five_minutes() {
        let requests = Requests::new(&config("http://localhost:9000", true)).expect("ok");
        let at = time();
        let user = Uuid::nil();
        for url in [
            requests.put(&key(), &at),
            requests.get(&key(), &at),
            requests.head(&key(), &at),
            requests.delete(&key(), &at),
            requests.list(user, Some("next+token"), &at),
            requests.users(None, &at),
        ] {
            let query = url.query().expect("signed");
            assert!(query.contains("X-Amz-Expires=300"), "{query}");
            assert!(query.contains("X-Amz-Date=20130524T000000Z"), "{query}");
            assert!(query.contains("X-Amz-Signature="), "{query}");
            assert!(!query.contains("wJalrXUtnFEMI"), "{query}");
        }
        let list = requests.list(user, Some("next+token"), &at);
        let query = list.query().expect("query");
        assert!(query.contains("list-type=2"));
        assert!(query.contains("max-keys=1000"));
        assert!(query.contains("prefix=00000000-0000-0000-0000-000000000000%2F"));
        assert!(query.contains("continuation-token=next%2Btoken"));
        let users = requests.users(None, &at);
        assert!(users.query().expect("query").contains("delimiter=%2F"));
    }

    #[test]
    fn signatures_change_with_the_key_and_the_time() {
        let requests = Requests::new(&config("http://localhost:9000", true)).expect("ok");
        let at = time();
        let later = Timestamp::from_second(1_369_353_601).expect("time");
        let first = requests.get(&key(), &at);
        assert_eq!(first, requests.get(&key(), &at));
        assert_ne!(first, requests.get(&key(), &later));
        assert_ne!(first, requests.get(&BlobKey::new(Uuid::nil(), "a2"), &at));
    }

    #[test]
    fn refuses_bad_endpoints_and_buckets() {
        for endpoint in ["", "ftp://example.com", "not a url", "/relative"] {
            assert_eq!(
                Requests::new(&config(endpoint, true)).err(),
                Some("S3_ENDPOINT"),
                "{endpoint}"
            );
        }
        let mut bad = config("https://s3.amazonaws.com", false);
        bad.bucket = "bad:bucket".to_owned();
        assert_eq!(Requests::new(&bad).err(), Some("S3_BUCKET"));
    }

    #[test]
    fn reads_file_listings() {
        let user = Uuid::nil();
        let name = key().name().to_owned();
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>examplebucket</Name><Prefix>{user}/</Prefix><KeyCount>3</KeyCount><MaxKeys>1000</MaxKeys>
  <EncodingType>url</EncodingType><IsTruncated>true</IsTruncated>
  <NextContinuationToken>1ueGcxLPRx1Tr</NextContinuationToken>
  <Contents><Key>{user}/{name}</Key><LastModified>2026-05-01T10:00:00.000Z</LastModified>
    <ETag>"abc"</ETag><Size>12</Size><StorageClass>STANDARD</StorageClass></Contents>
  <Contents><Key>{user}/notes.txt</Key><LastModified>2026-05-01T10:00:00.000Z</LastModified>
    <ETag>"def"</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents>
  <Contents><Key>{user}/{name}/nested</Key><LastModified>2026-05-01T10:00:00.000Z</LastModified>
    <ETag>"ghi"</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents>
</ListBucketResult>"#
        );
        let page = files(user, &xml).expect("parsed");
        assert_eq!(
            page.items,
            vec![Stored {
                key: key(),
                size: 12,
                modified: 1_777_629_600_000,
            }]
        );
        assert_eq!(page.next.as_deref(), Some("1ueGcxLPRx1Tr"));
        assert!(files(user, "<html>").is_err());
    }

    #[test]
    fn reads_user_folders() {
        let user = Uuid::new_v4();
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>examplebucket</Name><Prefix></Prefix><KeyCount>3</KeyCount><MaxKeys>1000</MaxKeys>
  <Delimiter>%2F</Delimiter><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>
  <CommonPrefixes><Prefix>{user}%2F</Prefix></CommonPrefixes>
  <CommonPrefixes><Prefix>backups%2F</Prefix></CommonPrefixes>
  <CommonPrefixes><Prefix>{}%2F</Prefix></CommonPrefixes>
</ListBucketResult>"#,
            user.simple()
        );
        let page = users(&xml).expect("parsed");
        assert_eq!(page.items, vec![user]);
        assert_eq!(page.next, None);
    }

    #[test]
    fn reads_error_codes() {
        let body = "<?xml version=\"1.0\"?><Error><Code>NoSuchBucket</Code>\
                    <Message>The specified bucket does not exist</Message></Error>";
        assert_eq!(error_code(body), Some("NoSuchBucket"));
        assert_eq!(error_code("<Error><Code>a b</Code></Error>"), None);
        assert_eq!(error_code("forbidden"), None);
    }
}
