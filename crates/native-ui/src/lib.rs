//! Ratatui renderer for a recorded Dirgha run-stream event log (NDJSON `seq`/`ts`/`type`/`data`).

use ratatui::backend::TestBackend;
use ratatui::prelude::*;
use ratatui::widgets::{Paragraph, Wrap};
use serde::Deserialize;
use serde_json::Value;

/// 60 fps frame deadline (research plan §5.2: paint at most once per budget).
pub const FRAME_BUDGET_MS: u64 = 16;

#[derive(Debug, Clone, Deserialize)]
pub struct RunEvent {
    pub seq: u64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub data: Value,
}

pub fn parse_event(line: &str) -> Result<RunEvent, serde_json::Error> {
    serde_json::from_str(line)
}

#[derive(Debug, Clone, Default)]
pub struct Scene {
    pub transcript: Vec<String>,
    pub status: String,
    streaming: bool,
}

impl Scene {
    pub fn apply(&mut self, event: &RunEvent) {
        let data = &event.data;
        let text = |key: &str| data[key].as_str().unwrap_or("").to_string();
        match event.kind.as_str() {
            "run_start" => self.status = format!("{} · mode {}", text("model"), text("mode")),
            "text_delta" => {
                let delta = text("delta");
                match self.transcript.last_mut() {
                    Some(last) if self.streaming => last.push_str(&delta),
                    _ => {
                        self.transcript.push(delta);
                        self.streaming = true;
                    }
                }
            }
            "text_end" => self.streaming = false,
            "tool_start" => {
                let input = &data["input"];
                self.transcript
                    .push(format!("[tool] {} {input}", text("name")));
            }
            "tool_end" if data["isError"].as_bool().unwrap_or(false) => self
                .transcript
                .push(format!("[tool error] {}", text("output"))),
            "tool_end" => self.transcript.push(format!(
                "[ok] {}ms",
                data["durationMs"].as_u64().unwrap_or(0)
            )),
            "turn_end" => {
                self.streaming = false;
                self.transcript
                    .push(format!("— turn end ({})", text("stopReason")));
            }
            "run_end" => {
                let exit = &data["exitCode"];
                self.status = format!("{} · {} · exit {exit}", self.status, text("status"));
            }
            _ => {}
        }
    }
}

#[derive(Debug, Default)]
pub struct FrameClock {
    next_at_ms: u64,
    pub frames: u32,
}

impl FrameClock {
    pub fn due(&mut self, now_ms: u64) -> bool {
        if now_ms < self.next_at_ms {
            return false;
        }
        self.next_at_ms = now_ms + FRAME_BUDGET_MS;
        self.frames += 1;
        true
    }
}

pub fn draw_frame(frame: &mut Frame, scene: &Scene) {
    let rows = Layout::vertical([Constraint::Min(1), Constraint::Length(1)]).split(frame.area());
    let texts = scene.transcript.iter().map(String::as_str);
    let body: Vec<Line> = texts.map(Line::from).collect();
    frame.render_widget(Paragraph::new(body).wrap(Wrap { trim: false }), rows[0]);
    frame.render_widget(Paragraph::new(scene.status.as_str()), rows[1]);
}

/// Draw one frame into the test backend and return the screen as text.
pub fn render(terminal: &mut Terminal<TestBackend>, scene: &Scene) -> String {
    let draw = |frame: &mut Frame| draw_frame(frame, scene);
    terminal.draw(draw).expect("draw");
    screen_text(terminal.backend().buffer())
}

fn screen_text(buffer: &Buffer) -> String {
    let area = buffer.area;
    let row = |y| {
        (0..area.width)
            .map(|x| buffer[(x, y)].symbol())
            .collect::<String>()
    };
    (0..area.height).map(row).collect::<Vec<_>>().join("\n")
}
