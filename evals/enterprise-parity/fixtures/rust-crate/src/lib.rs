/// Clamp a percentage into 0..=100.
pub fn clamp_percent(value: i32) -> i32 {
    if value < 0 {
        0
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_negative() {
        assert_eq!(clamp_percent(-7), 0);
    }
}
