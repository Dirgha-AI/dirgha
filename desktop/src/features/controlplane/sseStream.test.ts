import { describe, expect, it } from "vitest";

import { parseSseFrames } from "./sseStream";

describe("parseSseFrames", () => {
  it("reads the frame grammar the control plane writes", () => {
    const buffer =
      'event: dirgha\ndata: {"id":"evt_1","type":"approval.requested"}\nid: evt_1\n\n';
    const { frames, rest } = parseSseFrames(buffer);
    expect(rest).toBe("");
    expect(frames).toEqual([
      {
        event: "dirgha",
        id: "evt_1",
        data: '{"id":"evt_1","type":"approval.requested"}',
      },
    ]);
  });

  it("keeps a half-delivered frame for the next read", () => {
    const { frames, rest } = parseSseFrames('event: dirgha\ndata: {"id":"ev');
    expect(frames).toHaveLength(0);
    expect(rest).toBe('event: dirgha\ndata: {"id":"ev');
    const completed = parseSseFrames(`${rest}_1"}\n\n`);
    expect(completed.frames[0]?.data).toBe('{"id":"ev_1"}');
  });

  it("ignores heartbeats and yields nothing for them", () => {
    const { frames, rest } = parseSseFrames(": ping\n\n: ping\n\n");
    expect(frames).toHaveLength(0);
    expect(rest).toBe("");
  });

  it("joins multiple data lines and tolerates CRLF", () => {
    const { frames } = parseSseFrames("data: one\r\ndata: two\r\n\r\n");
    expect(frames[0]?.data).toBe("one\ntwo");
  });
});
