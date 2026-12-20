import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff, snapshotFromPatch } from '../parse.js';
import { TurnDiffTracker } from '../last-turn.js';

const GIT_PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
 export { a, b };
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const fresh = true;
+export const two = 2;
diff --git a/old.txt b/old.txt
deleted file mode 100644
index 4444444..0000000
--- a/old.txt
+++ /dev/null
@@ -1,1 +0,0 @@
-goodbye
diff --git a/img.png b/img.png
new file mode 100644
index 0000000..5555555
Binary files /dev/null and b/img.png differ
`;

describe('parseUnifiedDiff', () => {
  it('parses git patches with modified, added, deleted and binary files', () => {
    const result = parseUnifiedDiff(GIT_PATCH);
    expect(result.truncated).toBe(false);
    expect(result.files.map((f) => f.path)).toEqual([
      'src/a.ts',
      'src/new.ts',
      'old.txt',
      'img.png',
    ]);
    const modified = result.files[0]!;
    expect(modified.status).toBe('modified');
    expect(modified.additions).toBe(1);
    expect(modified.deletions).toBe(1);
    expect(modified.hunks[0]!.lines.map((l) => l.kind)).toEqual([
      'context',
      'del',
      'add',
      'context',
    ]);
    const added = result.files[1]!;
    expect(added.status).toBe('added');
    expect(added.additions).toBe(2);
    expect(added.deletions).toBe(0);
    const deleted = result.files[2]!;
    expect(deleted.status).toBe('deleted');
    expect(deleted.path).toBe('old.txt');
    expect(deleted.deletions).toBe(1);
    const binary = result.files[3]!;
    expect(binary.binary).toBe(true);
    expect(binary.hunks).toEqual([]);
  });

  it('keeps content lines that look like file headers inside a hunk', () => {
    const patch = `diff --git a/doc.md b/doc.md
--- a/doc.md
+++ b/doc.md
@@ -1,3 +1,3 @@
 keep
--- removed heading
+++ added heading
 tail
`;
    const result = parseUnifiedDiff(patch);
    expect(result.files).toHaveLength(1);
    const lines = result.files[0]!.hunks[0]!.lines;
    expect(lines.map((l) => [l.kind, l.text])).toEqual([
      ['context', 'keep'],
      ['del', '-- removed heading'],
      ['add', '++ added heading'],
      ['context', 'tail'],
    ]);
  });

  it('parses bare tool metadata patches without diff --git lines', () => {
    const patch = `--- src/one.ts
+++ src/one.ts
@@ -1,1 +1,1 @@
-old
+new
--- src/two.ts
+++ src/two.ts
@@ -1,1 +1,1 @@
-before
+after`;
    const result = parseUnifiedDiff(patch);
    expect(result.files.map((f) => f.path)).toEqual(['src/one.ts', 'src/two.ts']);
    expect(result.files[0]!.additions).toBe(1);
    expect(result.files[1]!.deletions).toBe(1);
  });

  it('merges repeated edits to the same path (last-turn tool metadata)', () => {
    const patch = `--- src/a.ts
+++ src/a.ts
@@ -1,1 +1,1 @@
-one
+two
--- src/a.ts
+++ src/a.ts
@@ -5,1 +5,1 @@
-three
+four`;
    const result = parseUnifiedDiff(patch);
    expect(result.files).toHaveLength(1);
    expect(result.files[0]!.hunks).toHaveLength(2);
    expect(result.files[0]!.additions).toBe(2);
    expect(result.files[0]!.deletions).toBe(2);
  });

  it('caps raw patch lines and reports omitted count', () => {
    const patch = Array.from({ length: 50 }, (_, i) => `+line ${i}`).join('\n');
    const wrapped = `--- a.txt\n+++ a.txt\n@@ -0,0 +1,50 @@\n${patch}\n`;
    const result = parseUnifiedDiff(wrapped, { maxLines: 10 });
    expect(result.truncated).toBe(true);
    expect(result.omittedLines).toBeGreaterThan(0);
  });

  it('snapshotFromPatch returns honest empty snapshot for empty patch', () => {
    const snap = snapshotFromPatch(null, 'last-turn');
    expect(snap.files).toEqual([]);
    expect(snap.emptyReason).toMatch(/No last-turn diff available/);
  });
});

describe('TurnDiffTracker', () => {
  it('records edit metadata across a turn and publishes on end', () => {
    const tracker = new TurnDiffTracker();
    expect(tracker.getLastTurn()).toBeNull();
    tracker.beginTurn();
    tracker.record({ diff: '--- a\n+++ a\n@@ -1,1 +1,1 @@\n-x\n+y' });
    tracker.record({ diff: '   ' });
    tracker.record({ diff: 42 });
    tracker.record({ diff: '--- b\n+++ b\n@@ -1,1 +1,1 @@\n-p\n+q' });
    expect(tracker.getLastTurn()).toBeNull();
    tracker.endTurn();
    const last = tracker.getLastTurn();
    expect(last).toContain('+++ a');
    expect(last).toContain('+++ b');
  });

  it('empty turn clears the previous last-turn diff', () => {
    const tracker = new TurnDiffTracker();
    tracker.beginTurn();
    tracker.record({ diff: '--- a\n+++ a\n@@ -1,1 +1,1 @@\n-x\n+y' });
    tracker.endTurn();
    expect(tracker.getLastTurn()).not.toBeNull();
    tracker.beginTurn();
    tracker.endTurn();
    expect(tracker.getLastTurn()).toBeNull();
  });
});
