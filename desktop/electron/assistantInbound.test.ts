import { describe, expect, it } from "vitest";

import { assistantMessageFromItems } from "./assistantInbound";

describe("assistantMessageFromItems", () => {
  it("joins unique urls and keeps download options on their own line", () => {
    expect(assistantMessageFromItems([
      { url: " https://youtu.be/a ", quality: "1080p", audio_only: true, download_subtitles: true },
      { url: "https://youtu.be/a" },
      { url: "https://youtu.be/b" },
    ])).toBe("https://youtu.be/a\nhttps://youtu.be/b\n下载选项：画质 1080p，仅音频，字幕");
  });

  it("returns an empty string when no url is present", () => {
    expect(assistantMessageFromItems([{ url: "  " }])).toBe("");
  });
});
