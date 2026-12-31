import { expect, it } from "vitest";
import { builder, call, configure, contract, decide, def, get, grant, individual, pin, restart, skill } from "../../__tests__/fixtures/learning.js";

it("returns ordered practice changes, retaining the history across restart but not source revocation", async () => {
  await configure({ enabled: ["individual", "memory"] });
  const grantId = await grant(await def("Validate settlement rows against the original invoice."));
  const { rules, applies, excludes, instructions } = contract(skill());
  const method = { kind: "playbook", rules, applies, excludes, instructions };
  const one = await individual([grantId], { method });
  await decide(one.id);
  const base = await get(one.id);
  const added = { ...method.rules[0]!, id: "b", principle: "Private settlement policy" };
  const two = await individual([grantId], {
    assetId: base.assetId, expectedRevision: base.revision, method: { ...method, rules: [...method.rules, added] },
  });
  await decide(two.id);
  const current = pin(await get(two.id));
  const history = await call("practice_history", current);
  expect(history).toMatchObject([
    { version: two.id, changes: [{ id: "b", after: added }] },
    { version: one.id, changes: [{ id: "a", after: method.rules[0] }] },
  ]);
  await expect(call("practice_history", current, builder)).rejects.toThrow();
  restart();
  expect(await call("practice_history", current)).toEqual(history);
  await call("context_revoke", { grantId });
  await expect(call("practice_history", current)).rejects.toThrow(/practice_required|stale_revision/);
  restart();
  await expect(call("practice_history", current)).rejects.toThrow(/practice_required|stale_revision/);
});
