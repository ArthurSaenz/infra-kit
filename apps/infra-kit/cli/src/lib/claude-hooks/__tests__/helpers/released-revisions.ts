/**
 * Every released hooks revision and what it covered. APPEND a row on a bump; never edit an old one —
 * repos hold launchers stamped with those values, audit compares a source repo against them, and
 * `__fixtures__/launchers/r<N>.mjs` must stay the byte copy `launcherSha256` names.
 *
 * The committed launcher already carries its final header, so the shipped file, `dist/claude-hooks/`
 * and every generated copy are the same bytes; `launcherSha256` hashes the whole file, header included.
 */
export const RELEASED_REVISIONS: Readonly<Record<number, { launcherSha256: string; blockDigest: string }>> = {
  1: {
    launcherSha256: 'f568c8604113bd0b515a53bf646a2f69677913fee14cf80bec318b51beb8f2d5',
    blockDigest: '5cb99d86b32cd57b8d3348d8409f8fb975cbf9d424ba233c22cec699259f1f00',
  },
  2: {
    launcherSha256: '2feca35354816d4f7ba244c94a6965286feb512ccdcdb394814c28ea037c2850',
    blockDigest: '5cb99d86b32cd57b8d3348d8409f8fb975cbf9d424ba233c22cec699259f1f00',
  },
  3: {
    launcherSha256: 'bad1237b1cb264de00448266016aa8a8530f2323392f13bf8843482f23dfac96',
    blockDigest: 'd8ea5bbf13c4a4d2dc95d7c18f575b8a707fc5c2992496557873ca3ab5547b1c',
  },
  4: {
    launcherSha256: 'd312bac6ccf359693cf00cd81d2e619e83014543dff924059bb92585fab0dc0a',
    blockDigest: 'e2e1b73299031fb0402fb0ccf56ab34b8d3cf0a548d7a74f68c35cdcadbc016e',
  },
}
