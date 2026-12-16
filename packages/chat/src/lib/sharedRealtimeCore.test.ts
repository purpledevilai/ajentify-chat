import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The realtime client core is shared with @ajentify/voice by COPY: these
 * files must be byte-identical in both packages (edit in ajentify-voice
 * first, then `cp` here). This test is the guard: it fails as soon as one of
 * them differs from an ajentify-voice checkout.
 *
 * Where the voice sources are looked for, first one that exists wins:
 *   1. `AJENTIFY_VOICE_SRC` — absolute or cwd-relative path of
 *      `<ajentify-voice>/packages/voice/src`.
 *   2. The sibling checkout: the directory beside this repository with the
 *      same name, `ajentify-chat` replaced by `ajentify-voice`
 *      (`ajentify-chat` ↔ `ajentify-voice`, and for git worktrees
 *      `ajentify-chat-wt-x` ↔ `ajentify-voice-wt-x`).
 * When neither exists (CI checks out this repository alone) the comparison
 * is skipped, not failed.
 */
const SHARED_FILES = ['stores/realtimeStore.ts', 'lib/JSONRPCPeer.ts', 'lib/uid.ts'];

const chatSrc = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function locateVoiceSrc(): string | null {
  const override = process.env.AJENTIFY_VOICE_SRC;
  if (override) {
    const dir = resolve(override);
    if (existsSync(dir)) return dir;
    console.warn(
      `[sharedRealtimeCore.test] AJENTIFY_VOICE_SRC=${override} does not exist; ` +
        'looking for a sibling ajentify-voice checkout instead.'
    );
  }
  // <repo>/packages/chat/src → <repo>
  const repoRoot = resolve(chatSrc, '..', '..', '..');
  const repoName = basename(repoRoot);
  if (!repoName.includes('ajentify-chat')) return null;
  const sibling = join(
    dirname(repoRoot),
    repoName.replace('ajentify-chat', 'ajentify-voice'),
    'packages',
    'voice',
    'src'
  );
  return existsSync(sibling) ? sibling : null;
}

const voiceSrc = locateVoiceSrc();

describe('realtime core shared with @ajentify/voice', () => {
  it('has all three files in this package', () => {
    for (const file of SHARED_FILES) {
      expect(existsSync(join(chatSrc, file)), `${file} is missing from packages/chat/src`).toBe(true);
    }
  });

  it.skipIf(voiceSrc === null)(
    `is byte-identical with ${voiceSrc ?? 'ajentify-voice (no checkout found: skipped)'}`,
    () => {
      for (const file of SHARED_FILES) {
        const theirs = join(voiceSrc as string, file);
        expect(existsSync(theirs), `${file} is missing from ${voiceSrc}`).toBe(true);
        const same = readFileSync(join(chatSrc, file)).equals(readFileSync(theirs));
        expect(
          same,
          `${file} differs from ${theirs}. The realtime core is edited in ajentify-voice first ` +
            `and copied verbatim: run \`cp ${theirs} ${join(chatSrc, file)}\` (or port your ` +
            `change to ajentify-voice), so that \`diff\` is empty.`
        ).toBe(true);
      }
    }
  );
});
