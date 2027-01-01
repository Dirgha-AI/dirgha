use dirgha_native_ui::{FRAME_BUDGET_MS, FrameClock, Scene, parse_event, render};
use ratatui::{Terminal, backend::TestBackend};
use std::time::{Duration, Instant};

const FIXTURE: &str = include_str!("fixtures/recorded-run.ndjson");

fn replay() -> Scene {
    let mut scene = Scene::default();
    for line in FIXTURE.lines().filter(|line| !line.trim().is_empty()) {
        scene.apply(&parse_event(line).expect("fixture event"));
    }
    scene
}

#[test]
fn renders_recorded_event_stream() {
    let scene = replay();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    let screen = render(&mut terminal, &scene);
    assert!(screen.contains("Reading the repo"), "{screen}");
    assert!(screen.contains("[tool] shell"), "{screen}");
    assert!(screen.contains("[ok] 12ms"), "{screen}");
    assert!(
        screen.contains("dirgha-test · mode default · ok · exit 0"),
        "{screen}"
    );
}

#[test]
fn coalesces_a_burst_into_one_frame() {
    let mut clock = FrameClock::default();
    assert!(clock.due(0));
    for ms in [1, 4, 9, 15] {
        assert!(!clock.due(ms), "burst event at {ms}ms must not draw");
    }
    assert!(clock.due(16));
    assert_eq!(clock.frames, 2);
}

#[test]
fn frame_p95_stays_within_budget() {
    let scene = replay();
    let mut terminal = Terminal::new(TestBackend::new(160, 48)).unwrap();
    for _ in 0..10 {
        render(&mut terminal, &scene);
    }
    let mut samples: Vec<Duration> = (0..200)
        .map(|_| {
            let start = Instant::now();
            render(&mut terminal, &scene);
            start.elapsed()
        })
        .collect();
    samples.sort();
    let p95 = samples[samples.len() * 95 / 100];
    let budget = Duration::from_millis(FRAME_BUDGET_MS);
    assert!(p95 < budget, "p95 frame {p95:?} exceeds {budget:?} budget");
}
