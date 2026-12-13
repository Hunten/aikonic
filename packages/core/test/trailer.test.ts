import { describe, expect, it } from 'vitest';
import { CRAFT_NOTES_DIR, craftNotesBlock, loadCraftNotes, MAX_NOTE_CHARS, pickCraftNotes } from '../src/screenplay/craftNotes';
import { checkTrailer, ORIGINALITY_RULE, trailerPrompt, trailerSystemPrompt, TrailerOutSchema } from '../src/screenplay/trailer';
import { envelope } from './fake-claude';

const brief = { prompt: 'o fată și un câine', genre: 'horror', visualStyle: 'cinematic-35mm', language: 'ro', aspect: '16:9' as const, targetSec: 60 };
const notes = [
  { key: 'horror', text: 'Dread before the scare. '.repeat(10) },
  { key: 'comedy', text: 'Rule of three.' },
  { key: 'sci-fi', text: 'One rule of the world.' },
  { key: 'christmas', text: 'Warmth after cold.' },
];

describe('trailer writer (one call)', () => {
  it('the prompt expands a vague idea first, asks for 8-12 shots of 4/6/8 s, SFX on every shot, voice profiles', () => {
    const p = trailerPrompt(brief);
    expect(p.startsWith('Write the whole trailer')).toBe(true);
    expect(p).toMatch(/expand it into a concrete, original premise/);
    expect(p).toMatch(/8-12 shots/);
    expect(p).toMatch(/4, 6 or 8 seconds/);
    expect(p).toMatch(/gender \(female or male, for the voice\) and ageGroup/);
    expect(p).toMatch(/<idea>\no fată și un câine\n<\/idea>/);
    const sys = trailerSystemPrompt(brief, [notes[0]!]);
    expect(sys).toContain(ORIGINALITY_RULE);
    expect(sys).toMatch(/Never reuse characters, plots, scenes, catchphrases or lines of existing films/);
    expect(sys).toMatch(/HOOK .* ESCALATION .* REVEAL .* TITLE/s);
    expect(sys).toMatch(/sfxCue on EVERY shot/);
    expect(sys).toMatch(/ElevenLabs v4 inline tags/);
    expect(sys).toContain('<craft genre="horror">');
  });

  it('checkTrailer normalises ids, keeps voice profiles, fills a missing SFX cue, enforces the shot count', () => {
    const out = TrailerOutSchema.parse(envelope('trailer-60').structured_output);
    const ok = checkTrailer(out);
    expect(ok.errors).toEqual([]);
    expect(ok.characters.map((c) => [c.id, c.gender])).toEqual([
      ['c1', 'female'],
      ['c2', 'male'],
    ]);
    expect(ok.chunk.shots.every((s) => s.sfxCue)).toBe(true);
    const few = { ...out, shots: out.shots.slice(0, 3) };
    expect(checkTrailer(few).errors.join()).toMatch(/8-12 shots \(got 3\)/);
  });

  it('a tagged line counts only its words', () => {
    const out = TrailerOutSchema.parse(envelope('trailer-60').structured_output);
    const d = out.shots.find((s) => s.kind === 'dialogue')!;
    d.durationSec = 4;
    d.dialogue[0]!.line = '[whispers] Unu doi trei patru [pause 1s] cinci șase șapte opt';
    expect(checkTrailer(out).errors.join()).not.toMatch(/dialogue line has/);
  });
});

describe('craft notes (technique only, bundled as data)', () => {
  it('picks the wizard genre first, then one detected from the idea; nothing when nothing fits', () => {
    expect(pickCraftNotes('horror', 'o fată și un câine', notes).map((n) => n.key)).toEqual(['horror']);
    expect(pickCraftNotes('comedy', 'un robot de Crăciun', notes).map((n) => n.key)).toEqual(['comedy', 'sci-fi']);
    expect(pickCraftNotes('documentary', 'zăpadă și Moș Crăciun', notes).map((n) => n.key)).toEqual(['christmas']);
    expect(pickCraftNotes('documentary', 'nimic', notes)).toEqual([]);
    expect(craftNotesBlock([])).toBe('');
  });

  it('long notes are cut; the bundled folder loads (whatever notes exist)', () => {
    const long = [{ key: 'horror', text: `${'a'.repeat(4000)}\n\n${'b'.repeat(4000)}` }];
    expect(pickCraftNotes('horror', '', long)[0]!.text.length).toBeLessThanOrEqual(MAX_NOTE_CHARS);
    const bundled = loadCraftNotes(CRAFT_NOTES_DIR);
    expect(bundled.every((n) => n.text.trim().length > 0 && /^[a-z0-9-]+$/.test(n.key))).toBe(true);
  });
});
