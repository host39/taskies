//! How often an account may look others up to invite them, and how many invitations may be open.
//! The answer to a lookup tells whether an account exists, so without a limit the owner of any
//! list could try out usernames and addresses.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use uuid::Uuid;

use crate::shared::errors::{DomainError, DomainResult};

pub const INVITE_LIMITED: &str = "INVITE_RATE_LIMITED";
/// Rule code for an account without room for another invitation (HTTP 429).
pub const TOO_MANY_INVITATIONS: &str = "TOO_MANY_INVITATIONS";
/// Most open invitations of an account, from everybody together.
pub const MAX_INVITATIONS: usize = 1_000;
/// Most open invitations of an account from one sender, so that nobody takes the room that the
/// invitations of others need.
pub const MAX_SENDER_INVITATIONS: usize = 100;
/// Most invitations on one page.
pub const INVITATION_PAGE: usize = 20;
const LOOKUPS: u32 = 20;
const WINDOW: Duration = Duration::from_secs(10 * 60);

/// The open invitations of an account before it gets another one.
#[derive(Clone, Copy, Debug)]
pub struct OpenInvitations {
    /// Those of the sender of the next one.
    pub sender: usize,
    pub total: usize,
}

impl OpenInvitations {
    /// Refuses the next invitation when there is no room for it.
    pub fn check(self) -> DomainResult<()> {
        let (limit, reason) = if self.sender >= MAX_SENDER_INVITATIONS {
            (
                MAX_SENDER_INVITATIONS,
                format!("This person has {MAX_SENDER_INVITATIONS} open invitations from you."),
            )
        } else if self.total >= MAX_INVITATIONS {
            (
                MAX_INVITATIONS,
                "This person has too many open invitations.".to_owned(),
            )
        } else {
            return Ok(());
        };
        Err(DomainError::business_rule(
            format!("{reason} Ask them to answer some first."),
            TOO_MANY_INVITATIONS,
        )
        .with_context("limit", limit))
    }
}

struct Window {
    start: Instant,
    used: u32,
}

/// Counts in memory, per process: a restart starts over.
#[derive(Default)]
pub(super) struct InviteLimit(Mutex<HashMap<Uuid, Window>>);

impl InviteLimit {
    /// Counts one lookup of `caller` at `now`, or refuses it.
    pub(super) fn count(&self, caller: Uuid, now: Instant) -> DomainResult<()> {
        let mut windows = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        windows.retain(|_, window| now.duration_since(window.start) < WINDOW);
        let window = windows.entry(caller).or_insert(Window {
            start: now,
            used: 0,
        });
        if window.used == LOOKUPS {
            let wait = WINDOW.saturating_sub(now.duration_since(window.start));
            return Err(DomainError::business_rule(
                "You have invited many people in a short time. Try again in a few minutes.",
                INVITE_LIMITED,
            )
            .with_context("retryAfterSecs", wait.as_secs()));
        }
        window.used += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_room_for_the_invitations_of_others() {
        let check = |sender, total| OpenInvitations { sender, total }.check();
        check(MAX_SENDER_INVITATIONS - 1, MAX_INVITATIONS - 1).expect("room for one more");
        for (sender, total, limit) in [
            (
                MAX_SENDER_INVITATIONS,
                MAX_SENDER_INVITATIONS,
                MAX_SENDER_INVITATIONS,
            ),
            (0, MAX_INVITATIONS, MAX_INVITATIONS),
        ] {
            let error = check(sender, total).expect_err("no room");
            assert_eq!(error.code(), TOO_MANY_INVITATIONS);
            assert_eq!(error.context()["limit"], limit);
        }
    }

    #[test]
    fn refuses_a_caller_past_the_limit_until_the_window_ends() {
        let limit = InviteLimit::default();
        let (caller, other) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let start = Instant::now();
        for _ in 0..LOOKUPS {
            limit.count(caller, start).expect("within the limit");
        }
        let error = limit.count(caller, start).expect_err("past the limit");
        assert_eq!(error.code(), INVITE_LIMITED);
        assert_eq!(error.context()["retryAfterSecs"], 600);
        limit.count(other, start).expect("counted on its own");
        limit
            .count(caller, start + WINDOW)
            .expect("a new window has begun");
    }
}
