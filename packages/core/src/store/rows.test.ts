import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("keeps SQLite statements alive across full GC, including nested scans and early returns", () => {
  const source = new URL("./rows.ts", import.meta.url).href;
  const test = `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    import { rowsOf } from ${JSON.stringify(source)};
    const db = new DatabaseSync(":memory:");
    const sql = "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?) SELECT i,json_object('i',i) AS payload FROM n";
    const open = count => rowsOf(db.prepare(sql),count);
    let i=0;
    for (const row of open(10000)) {
      assert.equal(++i,row.i);
      assert.deepEqual(JSON.parse(row.payload),{i});
      if (i%997===1) {
        for (const other of open(4)) {
          assert.equal(other.i,1);
          global.gc();
          break;
        }
      }
    }
    db.close();
    console.log(i);
  `;
  const count = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", test], {
    encoding: "utf8",
    timeout: 10000,
  });
  expect(count.trim()).toBe("10000");
});
