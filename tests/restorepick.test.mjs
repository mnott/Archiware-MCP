// pickCatalogRow: restore_version must restore the tar of the chosen version.
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { pickCatalogRow } = await import(pathToFileURL(join(root, "dist", "catalog.js")).href);

const rel = "Daten/summary.sh";
const base = "base/x-base-20261113.tar.zst";
const diff = "diff/x-diff-20261114.tar.zst";
// path, size, mtime, tar name, tar path, sha, unix mtime
const rows = [
  [rel, "6974", "2026-11-12 07:44:16", "x-base-20261113.tar.zst", base, "a", "1794469456"],
  [rel, "7411", "2026-11-13 06:10:56", "x-diff-20261114.tar.zst", diff, "b", "1794550256"],
];

test("tarPath of the diff tar picks the 7411 row", () => {
  assert.equal(pickCatalogRow(rows, rel, diff)[1], "7411");
  assert.equal(pickCatalogRow([...rows].reverse(), rel, base)[1], "6974");
});

test("without tarPath the newest version wins, whatever the row order", () => {
  assert.equal(pickCatalogRow(rows, rel)[1], "7411");
  assert.equal(pickCatalogRow([...rows].reverse(), rel)[1], "7411");
});

test("a tarPath that does not hold the path is an error", () => {
  assert.throws(() => pickCatalogRow(rows, rel, "other/tar.zst"), /not in tar other\/tar\.zst/);
});
