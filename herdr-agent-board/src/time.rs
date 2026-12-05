//! Timestamps without a date library.
//!
//! The transcripts and the declarations all carry RFC 3339 strings, and the
//! board only needs three things from them: compare two of them, measure how
//! long ago one was, and print a wall-clock time. Epoch seconds cover all
//! three, and the local offset comes from libc, which crossterm already pulls
//! in.

use std::time::{SystemTime, UNIX_EPOCH};

/// Seconds since the Unix epoch.
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Parse `2026-11-21T10:30:00+09:00`, `2026-11-21T01:30:00.123Z` and the like.
///
/// Fractional seconds are dropped; an unparseable string is `None` rather than
/// an error, because one odd line must not stop a transcript from loading.
pub fn parse(text: &str) -> Option<i64> {
    let text = text.trim();
    let bytes = text.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[13] != b':' {
        return None;
    }
    if bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ' {
        return None;
    }
    let num = |range: std::ops::Range<usize>| text.get(range)?.parse::<i64>().ok();
    let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hour, minute, second) = (num(11..13)?, num(14..16)?, num(17..19)?);

    let mut rest = &text[19..];
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
        rest = &frac[digits..];
    }
    let offset = match rest {
        "" | "Z" | "z" => 0,
        _ => {
            let sign = match rest.as_bytes()[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let body = rest[1..].replace(':', "");
            if body.len() != 4 {
                return None;
            }
            let h: i64 = body[..2].parse().ok()?;
            let m: i64 = body[2..].parse().ok()?;
            sign * (h * 3600 + m * 60)
        }
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset)
}

/// Howard Hinnant's algorithm: days from 1970-01-01 to a proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// The local UTC offset in seconds at `at`.
pub fn local_offset(at: i64) -> i64 {
    let t = at as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: both pointers are valid for the duration of the call and
    // localtime_r is the re-entrant variant.
    let ok = unsafe { !libc::localtime_r(&t, &mut tm).is_null() };
    if ok {
        tm.tm_gmtoff as i64
    } else {
        0
    }
}

/// RFC 3339 in local time, for writing declarations people may read.
pub fn format_rfc3339(at: i64) -> String {
    let offset = local_offset(at);
    let local = at + offset;
    let (y, mo, d) = civil_from_days(local.div_euclid(86_400));
    let secs = local.rem_euclid(86_400);
    let sign = if offset < 0 { '-' } else { '+' };
    let off = offset.abs();
    format!(
        "{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}{sign}{:02}:{:02}",
        secs / 3600,
        secs % 3600 / 60,
        secs % 60,
        off / 3600,
        off % 3600 / 60
    )
}

/// `14:05` in local time, with the date in front when it is not today.
pub fn clock(at: i64, now: i64) -> String {
    let local = at + local_offset(at);
    let today = (now + local_offset(now)).div_euclid(86_400);
    let day = local.div_euclid(86_400);
    let secs = local.rem_euclid(86_400);
    let hm = format!("{:02}:{:02}", secs / 3600, secs % 3600 / 60);
    if day == today {
        hm
    } else {
        let (_, mo, d) = civil_from_days(day);
        format!("{mo:02}/{d:02} {hm}")
    }
}

/// Local calendar date `YYYY-MM-DD` of `at`.
pub fn local_date(at: i64) -> String {
    let local = at + local_offset(at);
    let (y, mo, d) = civil_from_days(local.div_euclid(86_400));
    format!("{y:04}-{mo:02}-{d:02}")
}

/// `42s`, `5m`, `3h12m`, `2d4h`.
pub fn ago(seconds: i64) -> String {
    let s = seconds.max(0);
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 => format!("{}m", s / 60),
        3600..=86_399 => format!("{}h{:02}m", s / 3600, s % 3600 / 60),
        _ => format!("{}d{}h", s / 86_400, s % 86_400 / 3600),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_offsets_and_fractions_to_the_same_instant() {
        let a = parse("2026-11-21T10:30:00+09:00").unwrap();
        let b = parse("2026-11-21T01:30:00Z").unwrap();
        let c = parse("2026-11-21T01:30:00.987Z").unwrap();
        assert_eq!(a, b);
        assert_eq!(b, c);
    }

    #[test]
    fn epoch_matches_known_value() {
        assert_eq!(parse("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse("2000-03-01T00:00:00Z"), Some(951_868_800));
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(parse("yesterday"), None);
        assert_eq!(parse("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse("2026-11-21T10:30:00+0"), None);
    }

    #[test]
    fn format_round_trips() {
        let t = parse("2026-11-21T01:30:00Z").unwrap();
        assert_eq!(parse(&format_rfc3339(t)), Some(t));
    }

    #[test]
    fn ago_is_compact() {
        assert_eq!(ago(5), "5s");
        assert_eq!(ago(300), "5m");
        assert_eq!(ago(3 * 3600 + 12 * 60), "3h12m");
        assert_eq!(ago(2 * 86_400 + 4 * 3600), "2d4h");
    }
}
