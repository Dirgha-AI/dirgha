use battery_clamp::clamp_percent;

#[test]
fn clamps_above_hundred() {
    assert_eq!(clamp_percent(150), 100);
}

#[test]
fn keeps_in_range() {
    assert_eq!(clamp_percent(42), 42);
}
