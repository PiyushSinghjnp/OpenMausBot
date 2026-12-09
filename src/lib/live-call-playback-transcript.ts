export type PlaybackPosition = { played: number; speech: number; queued: number };

export type SpokenResponse = { segmentId: string; text: string };

export function confirmedNarrationPrefix(rendered: string, allowed: string): string {
  if (allowed.startsWith(rendered)) return rendered;
  return rendered.startsWith(allowed) ? allowed : "";
}

export function playback(audio: { playbackPosition?(): PlaybackPosition } | null): PlaybackPosition {
  return audio?.playbackPosition?.() ?? { played: 0, speech: 0, queued: 0 };
}

export class PlaybackTranscript {
  private marks: { at: number; text: string }[] = [];
  private heard = "";
  private lastSavedAt = 0;

  observe(position: PlaybackPosition, text: string): string | undefined {
    this.confirm(position.played);
    const last = this.marks.at(-1);
    if ((!last || position.queued - last.at >= 0.4) && this.marks.length < 160) {
      this.marks.push({ at: position.queued, text });
    }
    if (!this.heard || position.played - this.lastSavedAt < 15) return;
    this.lastSavedAt = position.played;
    return this.heard;
  }

  take(position: PlaybackPosition): string {
    this.confirm(position.played);
    const text = this.heard;
    this.clear();
    return text;
  }

  clear(): void {
    this.marks = [];
    this.heard = "";
  }

  private confirm(played: number): void {
    while (this.marks[0] && this.marks[0].at <= played + 0.001) this.heard = this.marks.shift()!.text;
  }
}

export function splitPlayedTranscript(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest) {
    const window = rest.slice(0, limit);
    const boundary = rest.length > window.length ? window.lastIndexOf(" ") : -1;
    let end = boundary > limit / 2 ? boundary : window.length;
    if (/[\uD800-\uDBFF]/.test(rest.charAt(end - 1))) end -= 1;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  return chunks;
}

export function isListeningAcknowledgment(text: string): boolean {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\s]+/gu, "").trim();
  return /^(?:m{2,}|h+m+|mm[- ]?hmm|yeah|yep|yes|ok(?:ay)?|uh huh|achh?a|accha|haan|हाँ|हां|हूँ|हूं|अच्छा|जी|ठीक है)$/iu.test(normalized);
}
