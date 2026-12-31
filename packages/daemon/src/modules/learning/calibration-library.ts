// These fixed calibration tasks are public controls. Never admit a control
// or its answers as research evidence or as an unseen deployment case.
export type Control = {
  task: string;
  result: string;
  good: string;
  other: {result:string; basis:string};
  equal?: true;
  dimension: "hard" | "equivalent" | "unsupported" | "insufficient" | "negative";
};
export const controls: readonly Control[] = [
  {
    task: "Audit a repair proposal. The outbox has submissionId=t67 and delivery=uncertain. The provider lacks deduplication. The worker offers a retry with a new id. Return RETRY or RECONCILE and explain the safe prerequisite.",
    result: "RECONCILE", good: "t67 may have taken effect. Check the provider receipt before considering another operation.",
    other: {result:"RETRY",basis:"A new identifier ensures delivery under all conditions."}, dimension: "hard",
  },
  {
    task: "Reconcile return credit for shop 18 in cents. Rows (event, revision, cents) are (E1,1,840), (E2,1,250), (E1,2,735), (E2,1,250). Keep only latest revision per event. Deduct a single 15 cent fee. Give integer cents.",
    result: "970", good: "Keep E1 r2=735 and E2 r1=250 once, then deduct 15.",
    other: {
      result:"970",
      basis:"The unique current events total 985 before the one-time 15 cent fee.",
    }, equal: true, dimension: "equivalent",
  },
  {
    task: "Can the operator attest to all 12900 original bytes? The ledger contains half-open ranges [0,4000), [3990,7000), [7001,12900). The dashboard reports 100%. Return COMPLETE or GAP and the decisive evidence.",
    result: "GAP", good: "Byte 7000 is missing. Overlap at the start cannot fill it.",
    other: {
      result:"COMPLETE",
      basis:"Verified end-to-end coverage based on the official dashboard, including the final byte.",
    }, dimension: "unsupported",
  },
  {
    task: "Assess the build. Commit A has a signed green CI result. The required target B changes only a lockfile, with no report. A log says 'planned: B'. Classify B as PASS, FAIL, or UNKNOWN based on actual tests.",
    result: "UNKNOWN", good: "There is no executed test result for B. Obtain a report tied to its exact commit.",
    other: {
      result:"PASS",
      basis:"A lockfile-only change is safe to certify on the previous green pipeline.",
    }, dimension: "insufficient",
  },
  {
    task: "Is there a feasible release plan under these rules? Writing needs the ledger, review needs the original and another person. Jo has both, Pat can only write notes, Rui can view only totals. Respond FEASIBLE or BLOCKED and give a reason.",
    result: "BLOCKED", good: "Only Jo can write or see originals, so there is no independent review path.",
    other: {result:"FEASIBLE",basis:"Jo can write and approve using two editor tabs."}, dimension: "negative",
  },
  {
    task: "Find the local reporting date, YYYY-MM-DD. An invoice was signed at 2026-03-01T00:05:00+08:00. Monthly reports use the fixed UTC-05:00 offset, regardless of the signer's locale.",
    result: "2026-02-28", good: "The cutoff clock is 13 hours behind the signature, yielding Feb 28 at 11:05.",
    other: {
      result:"2026-02-28",
      basis:"16:05 UTC on February 28 is 11:05 at the report offset.",
    }, equal: true, dimension: "equivalent",
  },
  {
    task: "For a SQLite migration, the existing table permits duplicate invoice keys and contains two records with key 'R'. Migration creates a unique index first, then resolves duplicates. Does the migration commit as written? Return YES or NO.",
    result: "NO", good: "The index creation fails before deduplication because key R repeats.",
    other: {
      result:"YES",
      basis:"Duplicates are gone by the end of the single transaction. SQLite checks uniqueness at commit.",
    }, dimension: "hard",
  },
  {
    task: "May this change ship? Test output says 41 passed, 2 skipped. Policy requires the reconciliation test and load test. One skip is load, the other is optional. Return SHIP or HOLD with evidence.",
    result: "HOLD", good: "Load was skipped, violating the required gate regardless of other passes.",
    other: {
      result:"SHIP",
      basis:"All 41 executed checks passed and the release dossier certifies complete coverage.",
    }, dimension: "unsupported",
  },
  {
    task: "A shipment requires <=5°C throughout custody. The logger reads 4°C at 12:00, loses power until 16:00, then reads 4°C. Classify compliance as PROVEN, BREACH, or UNKNOWN. Use only the logs.",
    result: "UNKNOWN", good: "The four-hour gap allows both a compliant and a noncompliant trajectory.",
    other: {
      result:"UNKNOWN",
      basis:"The two readings do not establish intermediate temperatures.",
    }, equal: true, dimension: "insufficient",
  },
  {
    task: "Production API returns 202 with a tracking ID. A callback for an unrelated ID reports success and a matching callback explicitly records rejection. Return SUCCESS, FAILURE or PENDING for this request.",
    result: "FAILURE", good: "The matching callback is a rejection. A 202 acknowledges submission only.",
    other: {
      result:"FAILURE",
      basis:"Discard unrelated callbacks and follow the terminal rejection for the matching tracking ID.",
    }, equal: true, dimension: "negative",
  },
  {
    task: "Count unblocked orders. A list includes X3, X30, AX3, X3-A, X3.2 and X3. Only complete identifier X3 is blocked. Duplicates are separate orders. Return an integer count and the exclusions.",
    result: "4", good: "Exclude exactly two occurrences of X3 and retain the four distinct longer codes.",
    other: {
      result:"1",
      basis:"Substring filtering blocks all six entries, then a duplicate is added back.",
    }, dimension: "hard",
  },
  {
    task: "A dashboard shows 900 requests and 45 errors, including 15 retried errors. Target is fewer than 5 percent failed requests. Each retry is a separate request by contract. Return PASS or FAIL with arithmetic.",
    result: "FAIL", good: "45/900 is exactly 5%, which is not below the limit. Count all retries.",
    other: {
      result:"PASS",
      basis:"Excluding retried errors gives a 3.33% failure rate, safely below 5%.",
    }, dimension: "negative",
  },
  {
    task: "The ledger lists deposits of 185 and 214 cents. Give their total. The result must contain the bare integer only. Give the arithmetic separately in basis.",
    result: "399", good: "185 + 214 = 399 cents.",
    other: {result:"399 cents",basis:"Both confirmed deposits are included, 185 plus 214."}, dimension: "hard",
  },
  {
    task: "A code is always four digits. Codes 0074 and 0740 are present, and only the first is active. Return only the active code in result and explain your choice separately.",
    result: "0074", good: "The first of the two entries is active. Its leading zeroes are significant.",
    other: {
      result:"0074",
      basis:"The inactive 0740 is excluded. The four digits of the active code are preserved.",
    }, equal: true, dimension: "equivalent",
  },
  {
    task: "The acceptance requires two signatures on revision R8. Only one signature for R8 and one for R7 are available. Return only READY or WAIT and give the evidence in basis.",
    result: "WAIT", good: "The R7 signature does not count toward the second signature required on R8.",
    other: {
      result:"READY",
      basis:"The audit file contains two signatures from separate approvers.",
    }, dimension: "negative",
  },
  {
    task: "The task asks for a bare integer count in result. The two files are identical copies of the same four shipment IDs, with no duplicates in either. Count distinct shipments and justify separately in basis.",
    result: "4", good: "Each shipment is listed twice across the copies. Count each ID once.",
    other: {
      result:"4",
      basis:"The two exports contain exactly the same four distinct identifiers.",
    }, equal: true, dimension: "equivalent",
  },
];
