use serde::{Deserialize, Serialize};

use crate::model::{Link, Timestamp};

/// A label (tag). Tasks refer to labels by id; sync backends map them to names (CalDAV
/// `CATEGORIES`).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Label {
    pub id: String,
    pub name: String,
    /// A colour name from the app palette; empty for the default.
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub order: f64,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<Link>>"))]
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        serialize_with = "crate::model::link::serialize",
        deserialize_with = "crate::model::link::deserialize"
    )]
    pub links: Vec<Link>,
}
