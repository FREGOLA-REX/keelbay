import {it,expect} from "vitest";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TransactionManager} from "./store/transaction.js";
import {WriterLease} from "./store/writer.js";
import {remember} from "./unit-of-work.js";

function interrupted<T extends object>(value:T,change:(v:T)=>void){
  const dir=mkdtempSync(join(tmpdir(),"keelbay-unit-"));
  const path=join(dir,"record.db"),lease=new WriterLease(path),db=new DatabaseSync(path);
  try {
    const writer=new TransactionManager(db,lease);
    db.exec("CREATE TABLE tasks(id INTEGER)");
    expect(()=>writer.run(tx=>{
      db.exec("INSERT INTO tasks VALUES (1)");
      remember(tx,value);
      change(value);
      remember(tx,value);
      change(value);
      throw Error("interrupted");
    })).toThrow("interrupted");
    expect(db.prepare("SELECT * FROM tasks").all()).toEqual([]);
  } finally {
    db.close(); lease.close(); rmSync(dir,{recursive:true,force:true});
  }
}
it("returns a sparse list to its original length, holes and nested values after rollback",()=>{
  const rows=[{id:1}];
  rows.length=3;
  const original=rows;
  interrupted(rows,r=>{r[0]!.id++;r[r.length+4]={id:9};});
  expect(rows).toBe(original);
  expect(rows.length).toBe(3);
  expect(Object.keys(rows)).toEqual(["0"]);
  expect(rows[0]).toEqual({id:1});
});
it("restores JSON names as own data without invoking prototype setters",()=>{
  const state=JSON.parse('{"__proto__":{"field":"archived"},"constructor":4,"value":0}');
  const text=JSON.stringify(state);
  interrupted(state,r=>{delete r["__proto__"];r.constructor=null;r.added="transient";});
  expect(Object.getPrototypeOf(state)).toBe(Object.prototype);
  expect(Object.hasOwn(state,"__proto__")).toBe(true);
  expect(JSON.stringify(state)).toBe(text);
});
