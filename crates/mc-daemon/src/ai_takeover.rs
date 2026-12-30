//! Drives the paired companion app's AI takeover state from the daemon's
//! control-lease owner. The tracker is a pure state machine with an injected
//! clock so renewal, retry and shutdown transitions stay deterministic in tests;
//! the background thread is the only boundary that turns lease ownership into
//! signed `AI` notifications on the phone.

use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::companion::{self, TakeoverNotifyError};

/// Takeover lease advertised to the phone with every start/refresh command.
pub const TAKEOVER_TTL_MS: u64 = 30_000;
/// How often an active takeover is renewed.
pub const TAKEOVER_REFRESH_MS: u64 = 10_000;
/// Retry interval after a transient notification failure.
pub const TAKEOVER_RETRY_MS: u64 = 2_000;
const MONITOR_TICK: Duration = Duration::from_millis(200);

/// One signed notification the monitor should send to the phone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TakeoverAction {
    /// Begin AI takeover (or retry a failed start).
    Start {
        /// Phone address on the LAN.
        ip: IpAddr,
    },
    /// Extend the active takeover before its TTL elapses.
    Refresh {
        /// Phone address on the LAN.
        ip: IpAddr,
    },
    /// Restore the phone's brightness/volume and clear takeover state.
    End {
        /// Phone address on the LAN.
        ip: IpAddr,
    },
}

impl TakeoverAction {
    /// Target phone address.
    #[must_use]
    pub fn ip(&self) -> IpAddr {
        match self {
            Self::Start { ip } | Self::Refresh { ip } | Self::End { ip } => *ip,
        }
    }
}

/// Result of delivering one notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryResult {
    /// The companion acknowledged the command (`OK`).
    Ok,
    /// An old companion answered `ERR invalid`; stop retrying this item.
    Unsupported,
    /// Transport/authentication failure, retried at a bounded interval.
    Failed,
}

/// Pure transition table from desired takeover target to phone actions.
#[derive(Debug, Default)]
pub struct TakeoverNotifier {
    desired: Option<IpAddr>,
    notified: Option<IpAddr>,
    unsupported: Option<IpAddr>,
    last_ok_ms: Option<u64>,
    last_attempt_ms: Option<u64>,
}

impl TakeoverNotifier {
    /// Advances the desired target and returns the next action to deliver, if
    /// any. Sets the attempt timestamp before returning so retries are bounded.
    pub fn next_action(&mut self, desired: Option<IpAddr>, now_ms: u64) -> Option<TakeoverAction> {
        if desired != self.desired {
            self.desired = desired;
            self.last_attempt_ms = None;
            if desired != self.unsupported {
                self.unsupported = None;
            }
        }
        let retry_due = self
            .last_attempt_ms
            .is_none_or(|last| now_ms.saturating_sub(last) >= TAKEOVER_RETRY_MS);
        let action = match (self.desired, self.notified) {
            (Some(desired), Some(notified)) if desired == notified => {
                if self.unsupported == Some(desired) {
                    return None;
                }
                let refresh_due = self
                    .last_ok_ms
                    .is_none_or(|last| now_ms.saturating_sub(last) >= TAKEOVER_REFRESH_MS);
                if !refresh_due || !retry_due {
                    return None;
                }
                TakeoverAction::Refresh { ip: desired }
            }
            // Switching phones: always end the old phone before starting the
            // new one so the old phone restores its original brightness/volume.
            (Some(_), Some(notified)) => {
                if !retry_due {
                    return None;
                }
                TakeoverAction::End { ip: notified }
            }
            (Some(desired), None) => {
                if self.unsupported == Some(desired) || !retry_due {
                    return None;
                }
                TakeoverAction::Start { ip: desired }
            }
            (None, Some(notified)) => {
                if !retry_due {
                    return None;
                }
                TakeoverAction::End { ip: notified }
            }
            (None, None) => return None,
        };
        self.last_attempt_ms = Some(now_ms);
        Some(action)
    }

    /// Applies the delivery outcome for the most recently returned action.
    pub fn on_result(&mut self, action: &TakeoverAction, result: DeliveryResult, now_ms: u64) {
        self.last_attempt_ms = Some(now_ms);
        match action {
            TakeoverAction::Start { ip } => match result {
                DeliveryResult::Ok => {
                    self.notified = Some(*ip);
                    self.unsupported = None;
                    self.last_ok_ms = Some(now_ms);
                    self.last_attempt_ms = None;
                }
                DeliveryResult::Unsupported => {
                    self.unsupported = Some(*ip);
                    self.last_ok_ms = None;
                    self.last_attempt_ms = None;
                }
                DeliveryResult::Failed => {}
            },
            TakeoverAction::Refresh { ip } => match result {
                DeliveryResult::Ok => {
                    self.notified = Some(*ip);
                    self.last_ok_ms = Some(now_ms);
                    self.last_attempt_ms = None;
                }
                DeliveryResult::Unsupported => {
                    // A companion that no longer knows AI is treated as off;
                    // do not send a pointless End or retry.
                    self.notified = None;
                    self.unsupported = Some(*ip);
                    self.last_ok_ms = None;
                    self.last_attempt_ms = None;
                }
                DeliveryResult::Failed => {}
            },
            TakeoverAction::End { ip } => match result {
                DeliveryResult::Ok | DeliveryResult::Unsupported => {
                    if self.notified == Some(*ip) {
                        self.notified = None;
                    }
                    if self.unsupported == Some(*ip) {
                        self.unsupported = None;
                    }
                    self.last_ok_ms = None;
                    self.last_attempt_ms = None;
                }
                DeliveryResult::Failed => {}
            },
        }
    }
}

fn deliver(action: &TakeoverAction) -> DeliveryResult {
    let key = match companion::pairing_key() {
        Ok(key) => key,
        Err(error) => {
            eprintln!("mirror-serve: AI takeover pairing key unavailable: {error}");
            return DeliveryResult::Failed;
        }
    };
    let active = !matches!(action, TakeoverAction::End { .. });
    match companion::notify_ai_takeover(action.ip(), &key, active, TAKEOVER_TTL_MS) {
        Ok(()) => DeliveryResult::Ok,
        Err(TakeoverNotifyError::Unsupported) => DeliveryResult::Unsupported,
        Err(error) => {
            eprintln!(
                "mirror-serve: AI takeover notification to {} failed: {error:?}",
                action.ip()
            );
            DeliveryResult::Failed
        }
    }
}

/// Spawns the takeover notification thread. `desired` reads the current lease
/// owner/session state and must not perform network IO or hold locks across
/// the return. The thread sends one best-effort End before exiting after
/// `stop` flips.
pub fn spawn_monitor<F>(stop: Arc<AtomicBool>, desired: F) -> std::io::Result<JoinHandle<()>>
where
    F: Fn() -> Option<IpAddr> + Send + 'static,
{
    std::thread::Builder::new()
        .name("mcl-ai-takeover".to_owned())
        .spawn(move || {
            let origin = Instant::now();
            let elapsed_ms = || {
                u64::try_from(origin.elapsed().as_millis()).unwrap_or(u64::MAX)
            };
            let mut notifier = TakeoverNotifier::default();
            let mut logged_failure: Option<(IpAddr, bool)> = None;
            while !stop.load(Ordering::SeqCst) {
                let target = desired();
                if let Some(action) = notifier.next_action(target, elapsed_ms()) {
                    let result = deliver(&action);
                    match result {
                        DeliveryResult::Ok => logged_failure = None,
                        DeliveryResult::Unsupported => {
                            if logged_failure != Some((action.ip(), true)) {
                                eprintln!(
                                    "mirror-serve: phone {} companion does not support AI takeover; skipping",
                                    action.ip()
                                );
                                logged_failure = Some((action.ip(), true));
                            }
                        }
                        DeliveryResult::Failed => {
                            logged_failure = None;
                        }
                    }
                    notifier.on_result(&action, result, elapsed_ms());
                }
                // Sleep in short slices so shutdown stays responsive without
                // changing the retry/renewal cadence.
                let wake_at = Instant::now() + MONITOR_TICK;
                while !stop.load(Ordering::SeqCst) && Instant::now() < wake_at {
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
            // Best-effort End before exit; phone TTL covers crashes/network loss.
            if let Some(action) = notifier.next_action(None, elapsed_ms()) {
                let _ = deliver(&action);
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(last: u8) -> IpAddr {
        IpAddr::from([192, 168, 1, last])
    }

    #[test]
    fn starts_renews_every_ten_seconds_and_ends_on_lease_loss() {
        let phone = ip(8);
        let mut n = TakeoverNotifier::default();
        assert_eq!(
            n.next_action(Some(phone), 1_000),
            Some(TakeoverAction::Start { ip: phone })
        );
        // 请求已发出但结果未知时不重复发送。
        assert_eq!(n.next_action(Some(phone), 1_100), None);
        n.on_result(&TakeoverAction::Start { ip: phone }, DeliveryResult::Ok, 1_000);

        assert_eq!(n.next_action(Some(phone), 10_999), None);
        let refresh = n
            .next_action(Some(phone), 11_000)
            .expect("refresh due");
        assert_eq!(refresh, TakeoverAction::Refresh { ip: phone });
        n.on_result(&refresh, DeliveryResult::Ok, 11_000);
        assert_eq!(n.next_action(Some(phone), 20_999), None);
        assert_eq!(
            n.next_action(Some(phone), 21_000),
            Some(TakeoverAction::Refresh { ip: phone })
        );
        n.on_result(
            &TakeoverAction::Refresh { ip: phone },
            DeliveryResult::Ok,
            21_000,
        );

        // 归属离开 AI：立即结束。
        assert_eq!(
            n.next_action(None, 22_000),
            Some(TakeoverAction::End { ip: phone })
        );
        n.on_result(&TakeoverAction::End { ip: phone }, DeliveryResult::Ok, 22_000);
        assert_eq!(n.next_action(None, 23_000), None);
    }

    #[test]
    fn failures_retry_at_a_bounded_interval_until_success() {
        let phone = ip(9);
        let mut n = TakeoverNotifier::default();
        let start = n.next_action(Some(phone), 1_000).expect("start");
        n.on_result(&start, DeliveryResult::Failed, 1_000);
        assert_eq!(n.next_action(Some(phone), 2_999), None);
        let retry = n.next_action(Some(phone), 3_000).expect("retry");
        assert_eq!(retry, TakeoverAction::Start { ip: phone });
        n.on_result(&retry, DeliveryResult::Failed, 3_100);
        assert_eq!(n.next_action(Some(phone), 5_099), None);
        let retry = n.next_action(Some(phone), 5_100).expect("retry");
        n.on_result(&retry, DeliveryResult::Ok, 5_200);
        assert_eq!(n.next_action(Some(phone), 15_199), None);
        assert_eq!(
            n.next_action(Some(phone), 15_200),
            Some(TakeoverAction::Refresh { ip: phone })
        );

        // End 失败也会重试；归属改变前不会丢失结束通知。
        assert_eq!(
            n.next_action(None, 16_000),
            Some(TakeoverAction::End { ip: phone })
        );
        n.on_result(&TakeoverAction::End { ip: phone }, DeliveryResult::Failed, 16_000);
        assert_eq!(n.next_action(None, 17_999), None);
        assert_eq!(
            n.next_action(None, 18_000),
            Some(TakeoverAction::End { ip: phone })
        );
    }

    #[test]
    fn old_companion_unsupported_stops_retrying_until_target_changes() {
        let phone = ip(10);
        let mut n = TakeoverNotifier::default();
        let start = n.next_action(Some(phone), 1_000).expect("start");
        n.on_result(&start, DeliveryResult::Unsupported, 1_000);
        for now in [2_000, 10_000, 60_000, 120_000] {
            assert_eq!(n.next_action(Some(phone), now), None);
        }
        // 离开 AI 后再进入新一次接管会重新尝试（配套软件可能已更新）。
        assert_eq!(n.next_action(None, 121_000), None);
        assert_eq!(
            n.next_action(Some(phone), 122_000),
            Some(TakeoverAction::Start { ip: phone })
        );

        // 已接管后续期时遇到旧版回复：停止续期且不发送结束。
        let mut n = TakeoverNotifier::default();
        n.on_result(
            &TakeoverAction::Start { ip: phone },
            DeliveryResult::Ok,
            1_000,
        );
        let refresh = n.next_action(Some(phone), 11_000).expect("refresh");
        n.on_result(&refresh, DeliveryResult::Unsupported, 11_000);
        assert_eq!(n.next_action(Some(phone), 12_000), None);
        assert_eq!(n.next_action(None, 30_000), None);
    }

    #[test]
    fn switching_phones_ends_the_old_phone_before_starting_the_new_one() {
        let old = ip(8);
        let new = ip(9);
        let mut n = TakeoverNotifier::default();
        let start = n.next_action(Some(old), 1_000).expect("start");
        n.on_result(&start, DeliveryResult::Ok, 1_000);

        assert_eq!(
            n.next_action(Some(new), 2_000),
            Some(TakeoverAction::End { ip: old })
        );
        // 旧手机结束失败时只重试旧手机，不会提前通知新手机。
        n.on_result(&TakeoverAction::End { ip: old }, DeliveryResult::Failed, 2_000);
        assert_eq!(n.next_action(Some(new), 3_000), None);
        let end = n.next_action(Some(new), 4_000).expect("end retry");
        assert_eq!(end, TakeoverAction::End { ip: old });
        n.on_result(&end, DeliveryResult::Ok, 4_000);
        assert_eq!(
            n.next_action(Some(new), 4_100),
            Some(TakeoverAction::Start { ip: new })
        );
    }

    #[test]
    fn no_action_for_desktop_or_empty_owner() {
        let mut n = TakeoverNotifier::default();
        assert_eq!(n.next_action(None, 1_000), None);
        assert_eq!(n.next_action(None, 2_000), None);
    }
}
