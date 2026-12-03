import assert from "node:assert/strict";
import { test } from "node:test";
import { qrMatrix, qrPath } from "../../src/lib/qr.ts";

// Decoding was checked against the macOS CoreImage QR detector for versions 1, 5, 8 and 10.
// These tests pin the structure so a regression is caught without a decoder.

function finderAt(m: boolean[][], x0: number, y0: number) {
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      assert.equal(m[y0 + y][x0 + x], d !== 2, `finder module ${x},${y}`);
    }
  }
}

test("size grows with the text and finders sit in three corners", () => {
  const link = "https://candor.example.com/companion#" + "a".repeat(43);
  for (const [text, size] of [["A", 21], [link, 37], ["x".repeat(150), 49], ["Z9".repeat(100), 57]] as const) {
    const m = qrMatrix(text);
    assert.equal(m.length, size);
    finderAt(m, 0, 0);
    finderAt(m, size - 7, 0);
    finderAt(m, 0, size - 7);
    // Timing pattern alternates between the finders.
    for (let i = 8; i < size - 8; i++) assert.equal(m[6][i], i % 2 === 0);
    // The dark module next to the lower-left finder.
    assert.equal(m[size - 8][8], true);
  }
});

test("encoding is deterministic", () => {
  assert.deepEqual(qrMatrix("hello world"), qrMatrix("hello world"));
});

test("text beyond version 10 is refused", () => {
  assert.throws(() => qrMatrix("x".repeat(300)), /too long/);
});

test("svg path has one square per dark module, offset by the quiet zone", () => {
  const m = qrMatrix("A");
  const dark = m.flat().filter(Boolean).length;
  const path = qrPath(m);
  assert.equal(path.split("M").length - 1, dark);
  assert.ok(path.startsWith("M4 4h1v1h-1z"));
});
