/** 把剪贴板、托盘、深链带来的下载项写成助手能直接处理的消息。 */

export type AssistantInboundItem = {
  url: string;
  quality?: string;
  audio_only?: boolean;
  download_subtitles?: boolean;
};

const QUALITIES = new Set(["best", "1080p", "720p", "480p", "360p"]);

export function assistantMessageFromItems(items: readonly AssistantInboundItem[]): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  const qualities = new Set<string>();
  let audio = false;
  let subtitles = false;
  for (const item of items) {
    const url = item.url.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    lines.push(url);
    if (item.quality && QUALITIES.has(item.quality)) qualities.add(item.quality);
    if (item.audio_only) audio = true;
    if (item.download_subtitles) subtitles = true;
  }
  if (lines.length === 0) return "";
  const options: string[] = [];
  if (qualities.size === 1) options.push(`画质 ${[...qualities][0]}`);
  if (audio) options.push("仅音频");
  if (subtitles) options.push("字幕");
  if (options.length) lines.push(`下载选项：${options.join("，")}`);
  return lines.join("\n");
}
